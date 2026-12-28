import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_AI_SERVICE_MODEL,
  DEFAULT_ANTIGRAVITY_MODEL,
  FALLBACK_ANTIGRAVITY_MODEL,
  type HasAgySignIn,
  type RunAgy,
  completeWithAntigravity,
  hasAgySignIn,
  runAgy,
} from "./antigravity.ts";
import { type SuggestionView, rpcContract } from "./contract.ts";
import {
  DEFAULT_CLAUDE_CODE_MODEL,
  type RunClaude,
  completeWithClaudeCode,
  runClaude,
} from "./claude-code.ts";
import {
  type ChatMessage,
  DEFAULT_HARNESS,
  HARNESSES,
  HARNESS_LABELS,
  type Harness,
  isHarness,
} from "./harness.ts";
import {
  DEFAULT_SUGGESTION_COUNT,
  MAX_SUGGESTION_COUNT,
  buildMessages,
  entryText,
  parseSuggestions,
} from "./suggest.ts";
import { type UsageLog, openUsageLog, usageTable } from "./usage.ts";

export const REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_ANTIGRAVITY_DAILY_LIMIT = 200;
const AI_SERVICE_SYSTEM_PROMPT =
  "Reply to the message. Reply with only what it asks for.";
const TIMED_OUT = Symbol("timed out");
const RECENT_USER_MESSAGES = 10;
const SIGNAL = "suggestion-changed";
const STORAGE_PREFIX = "suggestion:";

/** A finished attempt for the thread's latest turn, kept in plugin KV. */
const storedSchema = z.union([
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("ready"), options: z.array(z.string()).min(1) }),
    z.object({ state: z.literal("none") }),
    z.object({ state: z.literal("failed"), error: z.string() }),
    z.object({ state: z.literal("dismissed") }),
  ]),
  // Written by 0.1.4 and earlier, where a dismissal also stored no options.
  z
    .object({ options: z.array(z.string()) })
    .transform(({ options }) =>
      options.length > 0
        ? { state: "ready" as const, options }
        : { state: "dismissed" as const },
    ),
]);

type Stored = z.output<typeof storedSchema>;

interface Turn {
  title: string | null;
  assistantText: string;
}

interface Job {
  controller: AbortController;
  startedAt: number;
}

function storageKey(threadId: string): string {
  return `${STORAGE_PREFIX}${threadId}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pendingView(job: Job): SuggestionView {
  return { state: "pending", startedAt: job.startedAt };
}

function storedView(stored: Stored): SuggestionView {
  return stored.state === "dismissed" ? { state: "hidden" } : stored;
}

export interface PluginDeps {
  runAgy: RunAgy;
  runClaude: RunClaude;
  hasAgySignIn: HasAgySignIn;
}

const defaultDeps: PluginDeps = { runAgy, runClaude, hasAgySignIn };

type Backend =
  | { harness: "claude-code"; model: string }
  | { harness: "antigravity"; model: string; dailyLimit: number };

function complete(
  deps: PluginDeps,
  usage: UsageLog,
  backend: Backend,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  switch (backend.harness) {
    case "antigravity": {
      const spent =
        usage.callsToday("next-prompt", backend.model) >= backend.dailyLimit;
      const model = spent ? FALLBACK_ANTIGRAVITY_MODEL : backend.model;
      return completeWithAntigravity(
        deps.runAgy,
        model,
        messages,
        signal,
        usage.start("next-prompt", model),
      );
    }
    case "claude-code":
      return completeWithClaudeCode(
        deps.runClaude,
        backend.model,
        messages,
        signal,
      );
    default: {
      const _exhaustive: never = backend;
      return _exhaustive;
    }
  }
}

export function createPlugin(deps: PluginDeps = defaultDeps) {
  return async function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({
      enabled: {
        type: "boolean",
        label: "Suggest next prompts",
        description: "Write a suggested next message after each agent turn.",
        default: true,
      },
      harness: {
        type: "select",
        label: "Harness",
        description:
          "Where suggestions are written: Antigravity uses your Google AI subscription, Claude Code your Claude subscription.",
        options: [...HARNESSES],
        experimental_optionLabels: HARNESS_LABELS,
        default: DEFAULT_HARNESS,
      },
      antigravityModel: {
        type: "string",
        label: "Antigravity model",
        description:
          "Model id from `agy models`, such as gemini-helium-medium or gemini-4-neon-medium. Used when the harness is Antigravity.",
        default: DEFAULT_ANTIGRAVITY_MODEL,
      },
      antigravityDailyLimit: {
        type: "number",
        label: "Suggestions a day with the Antigravity model",
        description: `After this many in a day, ${FALLBACK_ANTIGRAVITY_MODEL} writes the rest until midnight, so a busy day can't use up your Google AI plan. \`bb next-prompt usage\` shows the count.`,
        default: DEFAULT_ANTIGRAVITY_DAILY_LIMIT,
        experimental_schema: z.number().int().min(1),
      },
      aiServiceModel: {
        type: "string",
        label: "Thread title and commit message model",
        description:
          "Model id from `agy models` that the Antigravity AI service uses for bb's thread titles and commit messages. bb allows 8 seconds for each, so pick a fast one.",
        default: DEFAULT_AI_SERVICE_MODEL,
      },
      claudeCodeModel: {
        type: "string",
        label: "Claude Code model",
        description:
          "Model alias or id for `claude --model`, such as sonnet, haiku or opus. Used when the harness is Claude Code.",
        default: DEFAULT_CLAUDE_CODE_MODEL,
      },
      count: {
        type: "number",
        label: "Suggestions",
        description: `How many next prompts to offer, from 1 to ${MAX_SUGGESTION_COUNT}. The model may offer fewer.`,
        default: DEFAULT_SUGGESTION_COUNT,
        experimental_schema: z.number().int().min(1).max(MAX_SUGGESTION_COUNT),
      },
    });

    const usage = await openUsageLog(bb.storage.kv, (error) => {
      bb.log.warn(`usage count: ${errorMessage(error)}`);
    });
    const inFlight = new Map<string, Job>();

    function changed(threadId: string) {
      bb.realtime.publish(SIGNAL, { threadId });
    }

    async function readStored(threadId: string): Promise<Stored | undefined> {
      const raw = await bb.storage.kv.get<unknown>(storageKey(threadId));
      if (raw === undefined) return undefined;
      const parsed = storedSchema.safeParse(raw);
      return parsed.success ? parsed.data : undefined;
    }

    function abortInFlight(threadId: string): boolean {
      const job = inFlight.get(threadId);
      job?.controller.abort();
      inFlight.delete(threadId);
      return job !== undefined;
    }

    async function forget(threadId: string) {
      const wasPending = abortInFlight(threadId);
      const existed =
        (await bb.storage.kv.get<unknown>(storageKey(threadId))) !== undefined;
      if (existed) await bb.storage.kv.delete(storageKey(threadId));
      if (wasPending || existed) changed(threadId);
    }

    async function userMessages(threadId: string): Promise<string[]> {
      const entries = await bb.sdk.threads.promptHistory({
        threadId,
        limit: String(RECENT_USER_MESSAGES),
      });
      return [...entries]
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((entry) => entryText(entry.input))
        .filter((text) => text.length > 0)
        .slice(-RECENT_USER_MESSAGES);
    }

    async function backendFromSettings(): Promise<Backend> {
      const config = await settings.get();
      const harness = isHarness(config.harness) ? config.harness : DEFAULT_HARNESS;
      if (harness === "claude-code") {
        return {
          harness,
          model: config.claudeCodeModel.trim() || DEFAULT_CLAUDE_CODE_MODEL,
        };
      }
      return {
        harness,
        model: config.antigravityModel.trim() || DEFAULT_ANTIGRAVITY_MODEL,
        dailyLimit: config.antigravityDailyLimit,
      };
    }

    async function write(
      threadId: string,
      turn: Turn,
      backend: Backend,
      signal: AbortSignal,
    ): Promise<Stored> {
      const config = await settings.get();
      const raw = await complete(
        deps,
        usage,
        backend,
        buildMessages({
          title: turn.title,
          userMessages: await userMessages(threadId),
          assistantText: turn.assistantText,
          count: config.count,
        }),
        signal,
      );
      const options = parseSuggestions(raw, config.count);
      return options.length > 0
        ? { state: "ready", options }
        : { state: "none" };
    }

    /**
     * Starts writing suggestions for the turn and marks the thread pending.
     * `done` resolves once the outcome is stored, unless a newer turn, a
     * dismissal or a retry replaced this job first.
     */
    function generate(
      threadId: string,
      turn: Turn,
    ): { job: Job; done: Promise<void> } {
      abortInFlight(threadId);
      const job: Job = {
        controller: new AbortController(),
        startedAt: Date.now(),
      };
      inFlight.set(threadId, job);
      changed(threadId);
      const done = settle(threadId, turn, job).catch((error: unknown) => {
        bb.log.warn(
          `storing suggestion for ${threadId} failed: ${errorMessage(error)}`,
        );
      });
      return { job, done };
    }

    async function settle(threadId: string, turn: Turn, job: Job) {
      const { signal } = job.controller;
      const timeout = setTimeout(
        () => job.controller.abort(TIMED_OUT),
        REQUEST_TIMEOUT_MS,
      );
      let outcome: Stored;
      let backend: Backend | null = null;
      try {
        backend = await backendFromSettings();
        outcome = await write(threadId, turn, backend, signal);
      } catch (error) {
        const message =
          signal.reason === TIMED_OUT && backend
            ? `${HARNESS_LABELS[backend.harness]} did not answer within ${REQUEST_TIMEOUT_MS / 1000}s`
            : errorMessage(error);
        outcome = { state: "failed", error: message };
      } finally {
        clearTimeout(timeout);
      }
      if (inFlight.get(threadId) !== job) return;
      inFlight.delete(threadId);
      if (outcome.state === "failed") {
        bb.log.warn(`suggestion for ${threadId} failed: ${outcome.error}`);
      }
      await bb.storage.kv.set(storageKey(threadId), outcome);
      changed(threadId);
    }

    /** What the banner shows, starting generation for an idle thread with no outcome yet. */
    async function view(threadId: string): Promise<SuggestionView> {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        if (
          thread.status !== "idle" ||
          thread.visibility === "hidden" ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null
        ) {
          return { state: "hidden" };
        }
        const job = inFlight.get(threadId);
        if (job) return pendingView(job);
        const stored = await readStored(threadId);
        if (stored) return storedView(stored);
        if (!(await settings.get()).enabled) return { state: "hidden" };
        const { output } = await bb.sdk.threads.output({ threadId });
        if (!output?.trim()) return { state: "hidden" };
        const started = inFlight.get(threadId);
        if (started) return pendingView(started);
        const turn = { title: thread.title ?? thread.titleFallback, assistantText: output };
        return pendingView(generate(threadId, turn).job);
      } catch (error) {
        const message = `Could not read the thread: ${errorMessage(error)}`;
        bb.log.warn(`suggestion for ${threadId} failed: ${message}`);
        return { state: "failed", error: message };
      }
    }

    bb.events.on("thread.active", ({ thread }) => changed(thread.id));
    bb.events.on("thread.failed", ({ thread }) => forget(thread.id));
    bb.events.on("thread.archived", ({ thread }) => forget(thread.id));
    bb.events.on("thread.deleted", ({ thread }) => forget(thread.id));

    bb.events.on("thread.idle", async (event) => {
      const { thread, lastAssistantText } = event;
      if (
        "experimental_contextCompactionOnly" in event &&
        event.experimental_contextCompactionOnly === true
      ) {
        changed(thread.id);
        return;
      }
      await forget(thread.id);
      if (thread.visibility === "hidden" || lastAssistantText === null) return;
      if (thread.parentThreadId !== null) {
        changed(thread.id);
        return;
      }
      if (!(await settings.get()).enabled) return;
      await generate(thread.id, {
        title: thread.title ?? thread.titleFallback,
        assistantText: lastAssistantText,
      }).done;
    });

    bb.rpc.register(rpcContract, {
      suggestion: ({ threadId }) => view(threadId),
      async retry({ threadId }) {
        abortInFlight(threadId);
        await bb.storage.kv.delete(storageKey(threadId));
        return view(threadId);
      },
      async dismiss({ threadId }) {
        abortInFlight(threadId);
        await bb.storage.kv.set(storageKey(threadId), {
          state: "dismissed",
        } satisfies Stored);
        changed(threadId);
        return { ok: true as const };
      },
    });

    bb.experimental_aiServices.register({
      id: "antigravity",
      displayName: "Antigravity",
      async complete(prompt, { signal }) {
        const { aiServiceModel } = await settings.get();
        const model = aiServiceModel.trim() || DEFAULT_AI_SERVICE_MODEL;
        return completeWithAntigravity(
          deps.runAgy,
          model,
          [
            { role: "system", content: AI_SERVICE_SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
          signal,
          usage.start("title-or-commit", model),
        );
      },
      async status() {
        return (await deps.hasAgySignIn())
          ? { ready: true }
          : {
              ready: false,
              message: "Not signed in: run `agy login` on the bb server",
            };
      },
    });

    bb.cli.register({
      name: "next-prompt",
      summary: "See how many Antigravity calls and tokens this plugin used",
      commands: [
        {
          name: "usage",
          summary: "Calls and tokens by day, task and model for the last 30 days",
          usage: "bb next-prompt usage [--json]",
        },
      ],
      async run(argv) {
        const [command, ...flags] = argv;
        if (command !== "usage" || flags.some((flag) => flag !== "--json")) {
          return {
            exitCode: command === undefined || command === "help" ? 0 : 1,
            stdout: "Usage: bb next-prompt usage [--json]",
          };
        }
        const entries = usage.entries();
        return {
          exitCode: 0,
          stdout: flags.includes("--json")
            ? JSON.stringify(entries)
            : usageTable(entries),
        };
      },
    });

    bb.log.info("Next Prompt ready");
  };
}

export default createPlugin();
