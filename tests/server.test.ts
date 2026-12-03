import assert from "node:assert/strict";
import test from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { SuggestionView } from "../contract.ts";
import { REQUEST_TIMEOUT_MS, createPlugin } from "../server.ts";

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
  fetch?: typeof fetch;
  threadsGet?: () => Promise<unknown>;
}) {
  const kv = options?.kv ?? new Map<string, unknown>();
  const events = new Map<string, Array<(payload: unknown) => unknown>>();
  const published: Array<{ signal: string; payload: unknown }> = [];
  let rpcHandlers: {
    suggestion: (args: { threadId: string }) => Promise<SuggestionView>;
    retry: (args: { threadId: string }) => Promise<SuggestionView>;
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
          options?.threadsGet ? options.threadsGet() : options?.thread ?? {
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

  const fakeFetch: typeof fetch = async (input, init) => {
    fetchCount += 1;
    if (options?.fetch) return options.fetch(input, init);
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

const READY: SuggestionView = {
  state: "ready",
  options: ["Delete them all", "Keep EO89 4K and delete the rest"],
};

const idleEvent = (id: string, lastAssistantText = "All done. Want me to delete the quarantine files?") => ({
  thread: { id, visibility: "visible", title: "Fix bug", titleFallback: null },
  lastAssistantText,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("persists suggestions across plugin reload", async () => {
  const sharedKv = new Map<string, unknown>();

  const first = makeHarness({ kv: sharedKv });
  await first.init();
  await first.emit("thread.idle", idleEvent("thr_1"));

  const reloaded = makeHarness({ kv: sharedKv });
  const rpc = await reloaded.init();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_1" }), READY);
  assert.equal(reloaded.getFetchCount(), 0);
});

test("reads suggestions stored by 0.1.4", async () => {
  const kv = new Map<string, unknown>([
    ["suggestion:thr_old", { options: ["Run the tests"] }],
    ["suggestion:thr_old_dismissed", { options: [] }],
  ]);
  const harness = makeHarness({ kv });
  const rpc = await harness.init();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_old" }), {
    state: "ready",
    options: ["Run the tests"],
  });
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_old_dismissed" }), {
    state: "hidden",
  });
  await settle();
  assert.equal(harness.getFetchCount(), 0);
});

test("reports pending while writing, then the suggestions", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = makeHarness({
    fetch: async () => {
      await gate;
      return Response.json({
        choices: [{ message: { content: "Delete them all\nKeep EO89 4K and delete the rest" } }],
      });
    },
  });
  const rpc = await harness.init();

  const idle = harness.emit("thread.idle", idleEvent("thr_wait"));
  await settle();
  const pending = await rpc.suggestion({ threadId: "thr_wait" });
  assert.equal(pending.state, "pending");

  release();
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_wait" }), READY);
});

test("lazily generates for an already-idle thread and reports pending first", async () => {
  const harness = makeHarness();
  const rpc = await harness.init();

  const initial = await rpc.suggestion({ threadId: "thr_idle" });
  assert.equal(initial.state, "pending");

  await settle();
  assert.equal(harness.getFetchCount(), 1);
  assert.deepEqual(harness.published.at(-1), {
    signal: "suggestion-changed",
    payload: { threadId: "thr_idle" },
  });
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_idle" }), READY);
  assert.equal(harness.getFetchCount(), 1);
});

test("reports an upstream error and keeps it until retried", async () => {
  let fail = true;
  const harness = makeHarness({
    fetch: async () =>
      fail
        ? Response.json({ error: { message: "Insufficient balance" } }, { status: 402 })
        : Response.json({ choices: [{ message: { content: "Run the tests" } }] }),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_err"));

  assert.deepEqual(await rpc.suggestion({ threadId: "thr_err" }), {
    state: "failed",
    error: "OpenCode Go HTTP 402: Insufficient balance",
  });
  await settle();
  assert.equal(harness.getFetchCount(), 1, "a failure is not retried on its own");

  fail = false;
  assert.equal((await rpc.retry({ threadId: "thr_err" })).state, "pending");
  await settle();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_err" }), {
    state: "ready",
    options: ["Run the tests"],
  });
});

test("reports a timeout as a failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = makeHarness({
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  });
  const rpc = await harness.init();
  const idle = harness.emit("thread.idle", idleEvent("thr_slow"));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(REQUEST_TIMEOUT_MS);
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_slow" }), {
    state: "failed",
    error: "OpenCode Go did not answer within 120s",
  });
});

test("reports none when the model sees no next step", async () => {
  const harness = makeHarness({ completionText: "NONE" });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_done"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_done" }), { state: "none" });
});

test("reports a failure to read the thread", async () => {
  const harness = makeHarness({
    threadsGet: async () => {
      throw new Error("bb server unreachable");
    },
  });
  const rpc = await harness.init();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_x" }), {
    state: "failed",
    error: "Could not read the thread: bb server unreachable",
  });
});

test("dismiss hides suggestions so reopening does not re-generate", async () => {
  const sharedKv = new Map<string, unknown>();
  const harness = makeHarness({ kv: sharedKv });
  const rpc = await harness.init();

  await rpc.dismiss({ threadId: "thr_dismissed" });

  const reloaded = makeHarness({ kv: sharedKv });
  const reloadedRpc = await reloaded.init();
  const result = await reloadedRpc.suggestion({ threadId: "thr_dismissed" });
  await settle();

  assert.deepEqual(result, { state: "hidden" });
  assert.equal(reloaded.getFetchCount(), 0);
});

test("dismissing while pending drops the late result", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = makeHarness({
    fetch: async () => {
      await gate;
      return Response.json({ choices: [{ message: { content: "Run the tests" } }] });
    },
  });
  const rpc = await harness.init();
  const idle = harness.emit("thread.idle", idleEvent("thr_d"));
  await settle();
  await rpc.dismiss({ threadId: "thr_d" });
  release();
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_d" }), { state: "hidden" });
});

test("thread.active clears persisted suggestions so the next turn generates fresh ones", async () => {
  const sharedKv = new Map<string, unknown>();
  const harness = makeHarness({ kv: sharedKv });
  const rpc = await harness.init();

  await harness.emit("thread.idle", idleEvent("thr_2", "Done"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_2" }), READY);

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
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_run" }), { state: "hidden" });
  await settle();
  assert.equal(running.getFetchCount(), 0);
});
