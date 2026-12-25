import assert from "node:assert/strict";
import test from "node:test";
import { runClaude } from "../claude-code.ts";
import { withFakeCommand } from "./fake-command.ts";

test("runClaude passes arguments and stdin and collects output", async () => {
  await withFakeCommand("claude", 'echo "$2"; cat; echo oops >&2; exit 3', async () => {
    const result = await runClaude(
      ["--model", "haiku"],
      "the prompt",
      new AbortController().signal,
    );
    assert.deepEqual(result, {
      code: 3,
      stdout: "haiku\nthe prompt",
      stderr: "oops\n",
    });
  });
});

test("runClaude reports the exit when claude quits without reading stdin", async () => {
  await withFakeCommand("claude", "echo login required >&2; exit 1", async () => {
    const result = await runClaude(
      [],
      "x".repeat(1_000_000),
      new AbortController().signal,
    );
    assert.deepEqual(result, { code: 1, stdout: "", stderr: "login required\n" });
  });
});

test("runClaude stops the process when aborted", async () => {
  await withFakeCommand("claude", "sleep 30", async () => {
    const controller = new AbortController();
    const running = runClaude([], "", controller.signal);
    controller.abort();
    await assert.rejects(running, { name: "AbortError" });
  });
});

test("runClaude explains a missing claude binary", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(runClaude([], "", new AbortController().signal), {
      message: /Claude Code is not installed on the bb server/,
    });
  } finally {
    process.env.PATH = path;
  }
});
