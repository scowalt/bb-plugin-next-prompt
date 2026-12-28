import assert from "node:assert/strict";
import test from "node:test";
import type {
  BbPluginApi,
  PluginAiServiceDeclaration,
  PluginCliRegistration,
} from "@get-bb/plugin-sdk";
import type { AgyRequest } from "../antigravity.ts";
import type { SuggestionView } from "../contract.ts";
import type { ProcessResult } from "../process.ts";
import { REQUEST_TIMEOUT_MS, createPlugin } from "../server.ts";

const agyResult = (response: string): ProcessResult => ({
  code: 0,
  stdout: [
    { event: "init", conversation_id: "c1" },
    {
      event: "result",
      result: {
        status: "SUCCESS",
        response,
        usage: { input_tokens: 2000, output_tokens: 50, total_tokens: 2050 },
      },
    },
  ]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join(""),
  stderr: "",
});

const agyError = (error: string): ProcessResult => ({
  code: 1,
  stdout: `${JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error } })}\n`,
  stderr: `error: ${error}\n`,
});

const assistantReply = "All done. Want me to delete the quarantine files?";

const visibleThread = (id: string) => ({
  id,
  status: "idle",
  visibility: "visible",
  archivedAt: null,
  deletedAt: null,
  parentThreadId: null,
  title: "Fix bug",
  titleFallback: null,
});

function makeHarness(options?: {
  kv?: Map<string, unknown>;
  thread?: ReturnType<typeof visibleThread>;
  output?: string | null;
  completionText?: string;
  runAgy?: (request: AgyRequest, signal: AbortSignal) => Promise<ProcessResult>;
  settings?: Record<string, unknown>;
  runClaude?: (args: readonly string[], stdin: string, signal: AbortSignal) => Promise<ProcessResult>;
  signedIn?: boolean;
  threadsGet?: () => Promise<unknown>;
}) {
  const { output = assistantReply } = options ?? {};
  const kv = options?.kv ?? new Map<string, unknown>();
  const events = new Map<string, Array<(payload: unknown) => unknown>>();
  const published: Array<{ signal: string; payload: unknown }> = [];
  let rpcHandlers: {
    suggestion: (args: { threadId: string }) => Promise<SuggestionView>;
    retry: (args: { threadId: string }) => Promise<SuggestionView>;
    dismiss: (args: { threadId: string }) => Promise<{ ok: true }>;
  } | null = null;
  const aiServices: PluginAiServiceDeclaration[] = [];
  let cli: PluginCliRegistration | null = null;
  let agyCount = 0;

  const bb = {
    settings: {
      define: () => ({
        get: async () => ({
          enabled: true,
          harness: "antigravity",
          antigravityModel: "gemini-helium-medium",
          antigravityDailyLimit: 300,
          aiServiceModel: "gemini-helium-low",
          claudeCodeModel: "sonnet",
          count: 3,
          ...options?.settings,
        }),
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
          options?.threadsGet ? options.threadsGet() : options?.thread ?? visibleThread(threadId),
        output: async () => ({ output }),
      },
    },
    experimental_aiServices: {
      register: (service: PluginAiServiceDeclaration) => {
        aiServices.push(service);
        return { dispose: () => {} };
      },
    },
    cli: {
      register: (registration: PluginCliRegistration) => {
        cli = registration;
      },
    },
    log: {
      info: () => {},
      warn: () => {},
    },
  } as unknown as BbPluginApi;

  const completionText =
    options?.completionText ?? "Delete them all\nKeep EO89 4K and delete the rest";

  async function init() {
    await createPlugin({
      runAgy: async (request, signal) => {
        agyCount += 1;
        if (options?.runAgy) return options.runAgy(request, signal);
        return agyResult(completionText);
      },
      runClaude: async (args, stdin, signal) => {
        if (!options?.runClaude) throw new Error("unexpected Claude Code call");
        return options.runClaude(args, stdin, signal);
      },
      hasAgySignIn: async () => options?.signedIn ?? true,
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
    aiServices,
    runCli: async (argv: string[]) => {
      assert.ok(cli, "the CLI should be registered");
      return cli.run(argv, {});
    },
    getAgyCount: () => agyCount,
  };
}

const READY: SuggestionView = {
  state: "ready",
  options: ["Delete them all", "Keep EO89 4K and delete the rest"],
};

const idleEvent = (id: string, lastAssistantText: string | null = assistantReply) => ({
  thread: visibleThread(id),
  lastAssistantText,
});

const compactionEvent = (id: string) => ({
  ...idleEvent(id, null),
  experimental_contextCompactionOnly: true,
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
  assert.equal(reloaded.getAgyCount(), 0);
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
  assert.equal(harness.getAgyCount(), 0);
});

test("compaction hides a pending suggestion without cancelling it", async () => {
  const threadId = "thr_wait";
  const thread = visibleThread(threadId);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = makeHarness({
    thread,
    output: null,
    runAgy: async () => {
      await gate;
      return agyResult("Delete them all\nKeep EO89 4K and delete the rest");
    },
  });
  const rpc = await harness.init();

  const idle = harness.emit("thread.idle", idleEvent(threadId));
  await new Promise((resolve) => setImmediate(resolve));
  const pending = await rpc.suggestion({ threadId });
  assert.equal(pending.state, "pending");
  thread.status = "active";
  await harness.emit("thread.active", { thread });
  assert.deepEqual(await rpc.suggestion({ threadId }), { state: "hidden" });
  thread.status = "idle";
  await harness.emit("thread.idle", compactionEvent(threadId));
  assert.deepEqual(await rpc.suggestion({ threadId }), pending);

  release();
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId }), READY);
  assert.equal(harness.getAgyCount(), 1);
});

test("lazily generates for an already-idle thread and reports pending first", async () => {
  const harness = makeHarness();
  const rpc = await harness.init();

  const initial = await rpc.suggestion({ threadId: "thr_idle" });
  assert.equal(initial.state, "pending");

  await settle();
  assert.equal(harness.getAgyCount(), 1);
  assert.deepEqual(harness.published.at(-1), {
    signal: "suggestion-changed",
    payload: { threadId: "thr_idle" },
  });
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_idle" }), READY);
  assert.equal(harness.getAgyCount(), 1);
});

test("reports an upstream error and keeps it until retried", async () => {
  let fail = true;
  const harness = makeHarness({
    runAgy: async () =>
      fail ? agyError("Quota limit reached") : agyResult("Run the tests"),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_err"));

  assert.deepEqual(await rpc.suggestion({ threadId: "thr_err" }), {
    state: "failed",
    error: "Antigravity failed: Quota limit reached",
  });
  await settle();
  assert.equal(harness.getAgyCount(), 1, "a failure is not retried on its own");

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
    runAgy: (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const rpc = await harness.init();
  const idle = harness.emit("thread.idle", idleEvent("thr_slow"));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(REQUEST_TIMEOUT_MS);
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_slow" }), {
    state: "failed",
    error: "Antigravity did not answer within 120s",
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
  assert.equal(reloaded.getAgyCount(), 0);
});

test("dismissing while pending drops the late result", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = makeHarness({
    runAgy: async () => {
      await gate;
      return agyResult("Run the tests");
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

test("hides suggestions while active and restores them after compaction without another request", async () => {
  const threadId = "thr_compact";
  const thread = visibleThread(threadId);
  const harness = makeHarness({ thread, output: null });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent(threadId));
  assert.deepEqual(await rpc.suggestion({ threadId }), READY);

  const change = { signal: "suggestion-changed", payload: { threadId } };
  harness.published.length = 0;
  thread.status = "active";
  await harness.emit("thread.active", { thread });
  assert.deepEqual(harness.published, [change]);
  assert.deepEqual(await rpc.suggestion({ threadId }), { state: "hidden" });

  thread.status = "idle";
  await harness.emit("thread.idle", compactionEvent(threadId));
  assert.deepEqual(await rpc.suggestion({ threadId }), READY);
  assert.deepEqual(harness.published, [change, change]);
  assert.equal(harness.getAgyCount(), 1);
});

test("compaction preserves a dismissal until the next reply", async () => {
  const threadId = "thr_dismissed";
  const harness = makeHarness({ output: null });
  const rpc = await harness.init();
  await rpc.dismiss({ threadId });
  await harness.emit("thread.active", { thread: { id: threadId } });
  await harness.emit("thread.idle", compactionEvent(threadId));
  assert.deepEqual(await rpc.suggestion({ threadId }), { state: "hidden" });
  assert.deepEqual(harness.kv.get(`suggestion:${threadId}`), { state: "dismissed" });

  await harness.emit("thread.active", { thread: { id: threadId } });
  await harness.emit("thread.idle", idleEvent(threadId));
  assert.deepEqual(await rpc.suggestion({ threadId }), READY);
});

test("a new reply replaces the previous suggestions", async () => {
  const threadId = "thr_reply";
  const harness = makeHarness({
    runAgy: async ({ stdin }) => agyResult(stdin.includes("Tests passed") ? "Ship it" : "Run the tests"),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent(threadId, "Done"));
  assert.deepEqual(await rpc.suggestion({ threadId }), { state: "ready", options: ["Run the tests"] });
  await harness.emit("thread.active", { thread: { id: threadId } });
  await harness.emit("thread.idle", idleEvent(threadId, "Tests passed"));
  assert.deepEqual(await rpc.suggestion({ threadId }), { state: "ready", options: ["Ship it"] });
});

for (const event of ["thread.idle", "thread.failed"]) {
  test(`${event} without a reply clears stale suggestions before a later compaction`, async () => {
    const threadId = "thr_empty";
    const harness = makeHarness({ output: null });
    const rpc = await harness.init();
    await harness.emit("thread.idle", idleEvent(threadId));
    await harness.emit("thread.active", { thread: { id: threadId } });
    if (event === "thread.idle") {
      await harness.emit(event, idleEvent(threadId, null));
    } else {
      await harness.emit(event, { thread: { id: threadId }, error: "Failed" });
    }
    await harness.emit("thread.active", { thread: { id: threadId } });
    await harness.emit("thread.idle", compactionEvent(threadId));
    assert.deepEqual(await rpc.suggestion({ threadId }), { state: "hidden" });
    assert.equal(harness.getAgyCount(), 1);
  });
}

test("does not lazily generate for non-idle or hidden threads", async () => {
  const running = makeHarness({
    thread: { ...visibleThread("thr_run"), status: "active" },
  });
  const rpc = await running.init();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_run" }), { state: "hidden" });
  await settle();
  assert.equal(running.getAgyCount(), 0);
});

function claudeResult(result: string, isError = false): ProcessResult {
  return {
    code: isError ? 1 : 0,
    stdout: JSON.stringify({ type: "result", is_error: isError, result }),
    stderr: "",
  };
}

test("writes suggestions with Claude Code and the configured model", async () => {
  const calls: Array<{ args: readonly string[]; stdin: string }> = [];
  const harness = makeHarness({
    settings: { harness: "claude-code", claudeCodeModel: "sonnet" },
    runClaude: async (args, stdin) => {
      calls.push({ args, stdin });
      return claudeResult("Delete them all\nKeep EO89 4K and delete the rest");
    },
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_claude"));

  assert.deepEqual(await rpc.suggestion({ threadId: "thr_claude" }), READY);
  assert.equal(harness.getAgyCount(), 0);
  assert.equal(calls.length, 1);
  const [{ args, stdin }] = calls;
  assert.equal(args[args.indexOf("--model") + 1], "sonnet");
  assert.match(args[args.indexOf("--system-prompt") + 1], /predict the next message/);
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.match(stdin, /Want me to delete the quarantine files\?/);
  assert.doesNotMatch(stdin, /predict the next message/);
});

test("asks Antigravity with the prompt split into system and user text", async () => {
  const requests: AgyRequest[] = [];
  const harness = makeHarness({
    runAgy: async (request) => {
      requests.push(request);
      return agyResult("Run the tests");
    },
  });
  await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_agy"));

  assert.equal(requests.length, 1);
  const [{ model, systemPrompt, stdin }] = requests;
  assert.equal(model, "gemini-helium-medium");
  assert.match(systemPrompt, /predict the next message/);
  const { event, message } = JSON.parse(stdin);
  assert.equal(event, "user");
  assert.match(message.content, /Want me to delete the quarantine files\?/);
  assert.doesNotMatch(message.content, /predict the next message/);
});

test("moves a retired harness and a blank model to the defaults", async () => {
  const models: string[] = [];
  const harness = makeHarness({
    settings: { harness: "opencode-go", antigravityModel: "  " },
    runAgy: async ({ model }) => {
      models.push(model);
      return agyResult("Run the tests");
    },
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_default"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_default" }), {
    state: "ready",
    options: ["Run the tests"],
  });
  assert.deepEqual(models, ["gemini-helium-medium"]);
});

for (const [id, error] of [
  ["thr_signed_out", "authentication failed or timed out"],
  ["thr_rejected", 'Eligibility check failed: oauth2: "invalid_grant" "Bad Request"'],
]) {
  test(`says how to sign in after: ${error}`, async () => {
    const harness = makeHarness({ runAgy: async () => agyError(error) });
    const rpc = await harness.init();
    await harness.emit("thread.idle", idleEvent(id));
    assert.deepEqual(await rpc.suggestion({ threadId: id }), {
      state: "failed",
      error: `Antigravity failed: ${error}. Run \`agy login\` on the bb server`,
    });
  });
}

test("reports an Antigravity failure that printed no result", async () => {
  const harness = makeHarness({
    runAgy: async () => ({ code: 2, stdout: "", stderr: "Starting\nunknown flag: --agent\n" }),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_crash"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_crash" }), {
    state: "failed",
    error: "Antigravity failed: unknown flag: --agent",
  });
});

test("reports a Claude Code error", async () => {
  const harness = makeHarness({
    settings: { harness: "claude-code" },
    runClaude: async () => claudeResult("Claude AI usage limit reached", true),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_limit"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_limit" }), {
    state: "failed",
    error: "Claude Code failed: Claude AI usage limit reached",
  });
});

test("reports a Claude Code crash from its stderr", async () => {
  const harness = makeHarness({
    settings: { harness: "claude-code" },
    runClaude: async () => ({
      code: 1,
      stdout: "",
      stderr: "Starting\nInvalid API key · Please run /login\n",
    }),
  });
  const rpc = await harness.init();
  await harness.emit("thread.idle", idleEvent("thr_login"));
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_login" }), {
    state: "failed",
    error: "Claude Code failed: Invalid API key · Please run /login",
  });
});

test("names the harness in a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = makeHarness({
    settings: { harness: "claude-code" },
    runClaude: (_args, _stdin, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const rpc = await harness.init();
  const idle = harness.emit("thread.idle", idleEvent("thr_slow_claude"));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(REQUEST_TIMEOUT_MS);
  await idle;
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_slow_claude" }), {
    state: "failed",
    error: "Claude Code did not answer within 120s",
  });
});

const TITLE_PROMPT = "You create concise titles for coding tasks.\n\nTask:\nFix the login test";

async function antigravityService(options: Parameters<typeof makeHarness>[0]) {
  const harness = makeHarness(options);
  await harness.init();
  const service = harness.aiServices.find(({ id }) => id === "antigravity");
  assert.ok(service?.complete && service.status);
  return { complete: service.complete, status: service.status };
}

test("answers bb's title prompt with Antigravity and the title model", async () => {
  let asked: AgyRequest | undefined;
  const { complete } = await antigravityService({
    settings: { antigravityModel: "gemini-4-neon-medium", aiServiceModel: "gemini-helium-low" },
    runAgy: async (request) => {
      asked = request;
      return agyResult("Fix the login test\n");
    },
  });
  const { signal } = new AbortController();
  assert.equal((await complete(TITLE_PROMPT, { signal })).trim(), "Fix the login test");
  assert.equal(asked?.model, "gemini-helium-low");
  assert.deepEqual(JSON.parse(asked?.stdin ?? ""), {
    event: "user",
    message: { content: TITLE_PROMPT },
  });
});

test("falls back to the default title model when the setting is blank", async () => {
  let model: string | undefined;
  const { complete } = await antigravityService({
    settings: { aiServiceModel: "  " },
    runAgy: async (request) => {
      model = request.model;
      return agyResult("Title");
    },
  });
  await complete(TITLE_PROMPT, { signal: new AbortController().signal });
  assert.equal(model, "gemini-helium-low");
});

test("fails the title when Antigravity fails, so bb can try its next AI service", async () => {
  const { complete } = await antigravityService({
    runAgy: async () => agyError("quota exceeded"),
  });
  await assert.rejects(async () => complete(TITLE_PROMPT, { signal: new AbortController().signal }), {
    message: "Antigravity failed: quota exceeded",
  });
});

test("stops agy when bb gives up on the title", async () => {
  const controller = new AbortController();
  const { complete } = await antigravityService({
    runAgy: (_request, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  const running = Promise.resolve(complete(TITLE_PROMPT, { signal: controller.signal }));
  setTimeout(() => controller.abort(new Error("8 seconds are up")), 10);
  await assert.rejects(running, { message: "8 seconds are up" });
});

test("is ready to write titles only while agy is signed in", async () => {
  assert.deepEqual(await (await antigravityService({ signedIn: true })).status(), { ready: true });
  assert.deepEqual(await (await antigravityService({ signedIn: false })).status(), {
    ready: false,
    message: "Not signed in: run `agy login` on the bb server",
  });
});

test("writes a subagent's suggestions only once its thread is opened", async () => {
  const harness = makeHarness();
  const rpc = await harness.init();
  const event = idleEvent("thr_child");
  await harness.emit("thread.idle", {
    ...event,
    thread: { ...event.thread, parentThreadId: "thr_parent" },
  });
  assert.equal(harness.getAgyCount(), 0);
  assert.deepEqual(harness.published, [
    { signal: "suggestion-changed", payload: { threadId: "thr_child" } },
  ]);
  assert.equal((await rpc.suggestion({ threadId: "thr_child" })).state, "pending");
  await settle();
  assert.deepEqual(await rpc.suggestion({ threadId: "thr_child" }), READY);
});

test("switches to the fallback model for the rest of a day over the limit", async () => {
  const models: string[] = [];
  const harness = makeHarness({
    settings: { antigravityModel: "gemini-4-neon-medium", antigravityDailyLimit: 2 },
    runAgy: async ({ model }) => {
      models.push(model);
      return agyResult("Run the tests");
    },
  });
  await harness.init();
  await Promise.all(
    ["thr_1", "thr_2", "thr_3"].map((id) => harness.emit("thread.idle", idleEvent(id))),
  );
  assert.deepEqual(models, [
    "gemini-4-neon-medium",
    "gemini-4-neon-medium",
    "gemini-helium-medium",
  ]);
});

test("keeps the day's count across a plugin reload", async () => {
  const kv = new Map<string, unknown>();
  const models: string[] = [];
  const options = {
    kv,
    settings: { antigravityModel: "gemini-4-neon-medium", antigravityDailyLimit: 1 },
    runAgy: async ({ model }: AgyRequest) => {
      models.push(model);
      return agyResult("Run the tests");
    },
  };
  for (const id of ["thr_1", "thr_2"]) {
    const harness = makeHarness(options);
    await harness.init();
    await harness.emit("thread.idle", idleEvent(id));
  }
  assert.deepEqual(models, ["gemini-4-neon-medium", "gemini-helium-medium"]);
});

test("reports calls and tokens by task and model", async () => {
  const harness = makeHarness();
  await harness.init();
  assert.deepEqual(await harness.runCli(["usage"]), {
    exitCode: 0,
    stdout: "No Antigravity calls counted yet.",
  });
  await harness.emit("thread.idle", idleEvent("thr_1"));
  await harness.emit("thread.idle", idleEvent("thr_2"));
  const [service] = harness.aiServices;
  assert.ok(service?.complete);
  await service.complete(TITLE_PROMPT, { signal: new AbortController().signal });
  const { stdout } = await harness.runCli(["usage", "--json"]);
  assert.deepEqual(
    JSON.parse(stdout ?? "").map(({ day: _day, ...entry }: { day: string }) => entry),
    [
      { task: "next-prompt", model: "gemini-helium-medium", calls: 2, inputTokens: 4000, outputTokens: 100 },
      { task: "title-or-commit", model: "gemini-helium-low", calls: 1, inputTokens: 2000, outputTokens: 50 },
    ],
  );
  assert.equal((await harness.runCli(["usage"])).stdout?.split("\n").length, 3);
  assert.equal((await harness.runCli(["nope"])).exitCode, 1);
});

test("loads and starts counting again when the stored usage is damaged", async () => {
  for (const damage of ["wrong shape", new Error("Unexpected token in JSON")]) {
    const kv = new Map<string, unknown>([["usage", damage]]);
    const get = kv.get.bind(kv);
    kv.get = (key) => {
      const value = get(key);
      if (value instanceof Error) throw value;
      return value;
    };
    const harness = makeHarness({ kv });
    await harness.init();
    await harness.emit("thread.idle", idleEvent("thr_1"));
    const { stdout } = await harness.runCli(["usage", "--json"]);
    assert.equal(JSON.parse(stdout ?? "")[0].calls, 1);
  }
});
