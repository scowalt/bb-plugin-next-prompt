import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  DEFAULT_AI_SERVICE_MODEL,
  DEFAULT_ANTIGRAVITY_MODEL,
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

export const REQUEST_TIMEOUT_MS = 120_000;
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

interface Backend {
  harness: Harness;
  model: string;
}

function complete(
  deps: PluginDeps,
  { harness, model }: Backend,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  switch (harness) {
    case "antigravity":
      return completeWithAntigravity(deps.runAgy, model, messages, signal);
    case "claude-code":
      return completeWithClaudeCode(deps.runClaude, model, messages, signal);
    default: {
      const _exhaustive: never = harness;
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
      const model =
        harness === "claude-code"
          ? config.claudeCodeModel.trim() || DEFAULT_CLAUDE_CODE_MODEL
          : config.antigravityModel.trim() || DEFAULT_ANTIGRAVITY_MODEL;
      return { harness, model };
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

    /** The idle thread's latest turn, or null when it shouldn't get suggestions. */
    async function idleTurn(threadId: string): Promise<Turn | null> {
      const thread = await bb.sdk.threads.get({ threadId });
      if (
        thread.status !== "idle" ||
        thread.visibility === "hidden" ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null
      ) {
        return null;
      }
      const { output } = await bb.sdk.threads.output({ threadId });
      if (output === null || !output.trim()) return null;
      return { title: thread.title ?? thread.titleFallback, assistantText: output };
    }

    /** What the banner shows, starting generation for an idle thread with no outcome yet. */
    async function view(threadId: string): Promise<SuggestionView> {
      const job = inFlight.get(threadId);
      if (job) return pendingView(job);
      const stored = await readStored(threadId);
      if (stored) return storedView(stored);
      if (!(await settings.get()).enabled) return { state: "hidden" };
      let turn: Turn | null;
      try {
        turn = await idleTurn(threadId);
      } catch (error) {
        const message = `Could not read the thread: ${errorMessage(error)}`;
        bb.log.warn(`suggestion for ${threadId} failed: ${message}`);
        return { state: "failed", error: message };
      }
      if (turn === null) return { state: "hidden" };
      const started = inFlight.get(threadId);
      if (started) return pendingView(started);
      return pendingView(generate(threadId, turn).job);
    }

    bb.events.on("thread.active", ({ thread }) => forget(thread.id));
    bb.events.on("thread.archived", ({ thread }) => forget(thread.id));
    bb.events.on("thread.deleted", ({ thread }) => forget(thread.id));

    bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
      await forget(thread.id);
      if (thread.visibility === "hidden" || lastAssistantText === null) return;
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
        return completeWithAntigravity(
          deps.runAgy,
          aiServiceModel.trim() || DEFAULT_AI_SERVICE_MODEL,
          [
            { role: "system", content: AI_SERVICE_SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
          signal,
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

    bb.log.info("Next Prompt ready");
  };
}

export default createPlugin();
