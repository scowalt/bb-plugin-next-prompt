import assert from "node:assert/strict";
import test from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createPlugin } from "../server.ts";

function makeHarness(options?: {
  kv?: Map<string, unknown>;
  thread?: {
    id: string;
    status: string;
    visibility: string;
    archivedAt: number | null;
    deletedAt: number | null;
    title: string | null;
    titleFallback: string | null;
  };
  output?: string | null;
  completionText?: string;
}) {
  const kv = options?.kv ?? new Map<string, unknown>();
  const events = new Map<string, Array<(payload: unknown) => unknown>>();
  const published: Array<{ signal: string; payload: unknown }> = [];
  let rpcHandlers: {
    suggestion: (args: { threadId: string }) => Promise<{ options: string[] }>;
    dismiss: (args: { threadId: string }) => Promise<{ ok: true }>;
  } | null = null;
  let fetchCount = 0;

  const bb = {
    settings: {
      define: () => ({
        get: async () => ({ enabled: true, model: "glm-5.3-flash", count: 3 }),
      }),
    },
    storage: {
      kv: {
        get: async <T>(key: string) => kv.get(key) as T | undefined,
        set: async (key: string, value: unknown) => {
          kv.set(key, value);
        },
        delete: async (key: string) => {
          kv.delete(key);
        },
        list: async (prefix = "") =>
          [...kv.keys()].filter((k) => k.startsWith(prefix)),
      },
    },
    realtime: {
      publish: (signal: string, payload: unknown) => {
        published.push({ signal, payload });
      },
    },
    events: {
      on: (name: string, handler: (payload: unknown) => unknown) => {
        const list = events.get(name) ?? [];
        list.push(handler);
        events.set(name, list);
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: typeof rpcHandlers) => {
        rpcHandlers = handlers;
      },
    },
    sdk: {
      threads: {
        promptHistory: async () => [],
        get: async ({ threadId }: { threadId: string }) =>
          options?.thread ?? {
            id: threadId,
            status: "idle",
            visibility: "visible",
            archivedAt: null,
            deletedAt: null,
            title: "Fix bug",
            titleFallback: null,
          },
        output: async () => ({
          output: options?.output ?? "All done. Want me to delete the quarantine files?",
        }),
      },
    },
    log: {
      info: () => {},
      warn: () => {},
    },
  } as unknown as BbPluginApi;

  const completionText =
    options?.completionText ?? "Delete them all\nKeep EO89 4K and delete the rest";

  const fakeFetch: typeof fetch = async () => {
    fetchCount += 1;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: completionText } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  async function init() {
    await createPlugin({
      fetch: fakeFetch,
      readKey: async () => "test-key",
    })(bb);
    assert.ok(rpcHandlers, "rpc handlers should be registered");
    return rpcHandlers;
  }

  async function emit(name: string, payload: unknown) {
    for (const handler of events.get(name) ?? []) {
      await handler(payload);
    }
  }

  return {
    kv,
    published,
    init,
    emit,
    getFetchCount: () => fetchCount,
  };
}

test("persists suggestions across plugin reload", async () => {
  const sharedKv = new Map<string, unknown>();

  const first = makeHarness({ kv: sharedKv });
  await first.init();
  await first.emit("thread.idle", {
    thread: {
      id: "thr_1",
      visibility: "visible",
      title: "Fix bug",
      titleFallback: null,
    },
    lastAssistantText: "All done. Want me to delete the quarantine files?",
  });

  // Simulate a plugin reload with a fresh plugin instance sharing the same KV store
  const reloaded = makeHarness({ kv: sharedKv });
  const rpc = await reloaded.init();
  const result = await rpc.suggestion({ threadId: "thr_1" });

  assert.deepEqual(result.options, [
    "Delete them all",
    "Keep EO89 4K and delete the rest",
  ]);
  assert.equal(reloaded.getFetchCount(), 0);
});

test("lazily generates suggestions for an already-idle thread with no cached entry", async () => {
  const harness = makeHarness();
  const rpc = await harness.init();

  const initial = await rpc.suggestion({ threadId: "thr_idle" });
  assert.deepEqual(initial.options, []);

  // Wait for background lazy generation to complete
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(harness.getFetchCount(), 1);
  assert.deepEqual(harness.published, [
    { signal: "suggestion-changed", payload: { threadId: "thr_idle" } },
  ]);

  const after = await rpc.suggestion({ threadId: "thr_idle" });
  assert.deepEqual(after.options, [
    "Delete them all",
    "Keep EO89 4K and delete the rest",
  ]);
  assert.equal(harness.getFetchCount(), 1);
});

test("dismiss persists empty options so reopening does not re-generate", async () => {
  const sharedKv = new Map<string, unknown>();
  const harness = makeHarness({ kv: sharedKv });
  const rpc = await harness.init();

  await rpc.dismiss({ threadId: "thr_dismissed" });

  const reloaded = makeHarness({ kv: sharedKv });
  const reloadedRpc = await reloaded.init();
  const result = await reloadedRpc.suggestion({ threadId: "thr_dismissed" });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(result.options, []);
  assert.equal(reloaded.getFetchCount(), 0);
});

test("thread.active clears persisted suggestions so the next turn generates fresh ones", async () => {
  const sharedKv = new Map<string, unknown>();
  const harness = makeHarness({ kv: sharedKv });
  const rpc = await harness.init();

  await harness.emit("thread.idle", {
    thread: {
      id: "thr_2",
      visibility: "visible",
      title: "Fix bug",
      titleFallback: null,
    },
    lastAssistantText: "Done",
  });
  assert.equal((await rpc.suggestion({ threadId: "thr_2" })).options.length, 2);

  await harness.emit("thread.active", { thread: { id: "thr_2" } });
  assert.equal(sharedKv.has("suggestion:thr_2"), false);
});

test("does not lazily generate for non-idle or hidden threads", async () => {
  const running = makeHarness({
    thread: {
      id: "thr_run",
      status: "running",
      visibility: "visible",
      archivedAt: null,
      deletedAt: null,
      title: "Running",
      titleFallback: null,
    },
  });
  const rpc = await running.init();
  await rpc.suggestion({ threadId: "thr_run" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(running.getFetchCount(), 0);
});
