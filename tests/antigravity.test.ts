import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { runAgy } from "../antigravity.ts";
import { withFakeCommand } from "./fake-command.ts";

const request = {
  model: "gemini-helium-medium",
  systemPrompt: "You predict the next message.",
  stdin: "the prompt\n",
};

test("runAgy gives agy a home with only the agent and the sign-in, then removes it", async () => {
  const script = `echo "$HOME"; echo "$*"; cat
cat "$HOME/.gemini/config/agents/next-prompt.md"
readlink "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
find "$HOME" ! -type d | wc -l | tr -d ' '`;
  await withFakeCommand("agy", script, async () => {
    const { code, stdout } = await runAgy(request, new AbortController().signal);
    assert.equal(code, 0);
    const [home, args, prompt, ...rest] = stdout.trimEnd().split("\n");
    assert.notEqual(home, process.env.HOME);
    assert.equal(existsSync(home), false);
    assert.match(args, /--agent next-prompt --model gemini-helium-medium$/);
    assert.equal(prompt, "the prompt");
    assert.ok(rest.includes("excludeDefaultComponents: true"));
    assert.ok(rest.includes("tools: []"));
    assert.ok(rest.includes("You predict the next message."));
    assert.match(rest.at(-2) ?? "", /\/\.gemini\/antigravity-cli\/antigravity-oauth-token$/);
    assert.equal(rest.at(-1), "2");
  });
});

test("runAgy stops agy when aborted", async () => {
  await withFakeCommand("agy", "exec sleep 30", async () => {
    const controller = new AbortController();
    const running = runAgy(request, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(running, { name: "AbortError" });
  });
});

test("runAgy explains a missing agy binary", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(runAgy(request, new AbortController().signal), {
      message: /Antigravity is not installed on the bb server/,
    });
  } finally {
    process.env.PATH = path;
  }
});
