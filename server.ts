import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "./contract.ts";
import { DEFAULT_MODEL, complete, readOpencodeGoKey } from "./opencode-go.ts";
import {
  DEFAULT_SUGGESTION_COUNT,
  MAX_SUGGESTION_COUNT,
  buildMessages,
  entryText,
  parseSuggestions,
} from "./suggest.ts";

const REQUEST_TIMEOUT_MS = 120_000;
const TIMED_OUT = Symbol("timed out");
const RECENT_USER_MESSAGES = 10;
const SIGNAL = "suggestion-changed";
const STORAGE_PREFIX = "suggestion:";

interface StoredSuggestion {
  options: string[];
}

function storageKey(threadId: string): string {
  return `${STORAGE_PREFIX}${threadId}`;
}

export interface PluginDeps {
  fetch: typeof fetch;
  readKey: () => Promise<string>;
}

const defaultDeps: PluginDeps = {
  fetch: globalThis.fetch,
  readKey: () => readOpencodeGoKey(),
};

export function createPlugin(deps: PluginDeps = defaultDeps) {
  return async function plugin(bb: BbPluginApi) {
    const settings = bb.settings.define({
      enabled: {
        type: "boolean",
        label: "Suggest next prompts",
        description: "Write a suggested next message after each agent turn.",
        default: true,
      },
      model: {
        type: "string",
        label: "Model",
        description:
          "OpenCode Go model id, such as glm-5.3-flash or deepseek-v4.1-flash.",
        default: DEFAULT_MODEL,
      },
      count: {
        type: "number",
        label: "Suggestions",
        description: `How many next prompts to offer, from 1 to ${MAX_SUGGESTION_COUNT}. The model may offer fewer.`,
        default: DEFAULT_SUGGESTION_COUNT,
        experimental_schema: z.number().int().min(1).max(MAX_SUGGESTION_COUNT),
      },
    });

    const inFlight = new Map<string, AbortController>();

    function abortInFlight(threadId: string) {
      inFlight.get(threadId)?.abort();
      inFlight.delete(threadId);
    }

    async function forget(threadId: string) {
      abortInFlight(threadId);
      const existing = await bb.storage.kv.get<StoredSuggestion>(
        storageKey(threadId),
      );
      if (existing !== undefined) {
        await bb.storage.kv.delete(storageKey(threadId));
        if (existing.options.length > 0) {
          bb.realtime.publish(SIGNAL, { threadId });
        }
      }
    }

    async function dismiss(threadId: string) {
      abortInFlight(threadId);
      await bb.storage.kv.set(storageKey(threadId), {
        options: [],
      } satisfies StoredSuggestion);
      bb.realtime.publish(SIGNAL, { threadId });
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

    async function runSuggest(
      threadId: string,
      title: string | null,
      assistantText: string,
      controller: AbortController,
    ) {
      const config = await settings.get();
      const model = config.model.trim() || DEFAULT_MODEL;
      const count = config.count;
      const raw = await complete(
        deps,
        model,
        buildMessages({
          title,
          userMessages: await userMessages(threadId),
          assistantText,
          count,
        }),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const options = parseSuggestions(raw, count);
      await bb.storage.kv.set(storageKey(threadId), {
        options,
      } satisfies StoredSuggestion);
      if (options.length > 0) {
        bb.realtime.publish(SIGNAL, { threadId });
      }
    }

    async function suggest(
      threadId: string,
      title: string | null,
      assistantText: string,
    ) {
      const controller = new AbortController();
      inFlight.set(threadId, controller);
      const timeout = setTimeout(
        () => controller.abort(TIMED_OUT),
        REQUEST_TIMEOUT_MS,
      );
      try {
        await runSuggest(threadId, title, assistantText, controller);
      } catch (error) {
        if (!controller.signal.aborted) {
          bb.log.warn(
            `suggestion for ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        clearTimeout(timeout);
        if (controller.signal.reason === TIMED_OUT) {
          bb.log.warn(
            `suggestion for ${threadId} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
          );
        }
        if (inFlight.get(threadId) === controller) inFlight.delete(threadId);
      }
    }

    async function maybeSuggestIdle(threadId: string) {
      if (inFlight.has(threadId)) return;
      const controller = new AbortController();
      inFlight.set(threadId, controller);
      const timeout = setTimeout(
        () => controller.abort(TIMED_OUT),
        REQUEST_TIMEOUT_MS,
      );
      try {
        if (!(await settings.get()).enabled) return;
        const thread = await bb.sdk.threads.get({
          threadId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (
          thread.status !== "idle" ||
          thread.visibility === "hidden" ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null
        ) {
          return;
        }
        const { output } = await bb.sdk.threads.output({
          threadId,
          signal: controller.signal,
        });
        if (controller.signal.aborted || output === null || !output.trim()) {
          return;
        }
        await runSuggest(
          thread.id,
          thread.title ?? thread.titleFallback,
          output,
          controller,
        );
      } catch (error) {
        if (!controller.signal.aborted) {
          bb.log.warn(
            `suggestion for ${threadId} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } finally {
        clearTimeout(timeout);
        if (controller.signal.reason === TIMED_OUT) {
          bb.log.warn(
            `suggestion for ${threadId} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
          );
        }
        if (inFlight.get(threadId) === controller) inFlight.delete(threadId);
      }
    }

    bb.events.on("thread.active", ({ thread }) => forget(thread.id));
    bb.events.on("thread.archived", ({ thread }) => forget(thread.id));
    bb.events.on("thread.deleted", ({ thread }) => forget(thread.id));

    bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
      await forget(thread.id);
      if (thread.visibility === "hidden" || lastAssistantText === null) return;
      if (!(await settings.get()).enabled) return;
      await suggest(
        thread.id,
        thread.title ?? thread.titleFallback,
        lastAssistantText,
      );
    });

    bb.rpc.register(rpcContract, {
      async suggestion({ threadId }) {
        const stored = await bb.storage.kv.get<StoredSuggestion>(
          storageKey(threadId),
        );
        if (stored !== undefined) {
          return { options: stored.options };
        }
        void maybeSuggestIdle(threadId);
        return { options: [] };
      },
      async dismiss({ threadId }) {
        await dismiss(threadId);
        return { ok: true as const };
      },
    });

    bb.log.info("Next Prompt ready");
  };
}

export default createPlugin();
