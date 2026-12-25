import { z } from "zod";
import { type ChatMessage, splitMessages } from "./harness.ts";
import { type ProcessResult, lastLine, runProcess } from "./process.ts";

export const DEFAULT_CLAUDE_CODE_MODEL = "sonnet";

export type RunClaude = (
  args: readonly string[],
  stdin: string,
  signal: AbortSignal,
) => Promise<ProcessResult>;

const resultSchema = z.object({
  is_error: z.boolean(),
  result: z.string().optional(),
  subtype: z.string().optional(),
});

export const runClaude: RunClaude = (args, stdin, signal) =>
  runProcess({
    command: "claude",
    args,
    stdin,
    signal,
    missing:
      "Claude Code is not installed on the bb server: install `claude` and sign in to your subscription",
  });

export function claudeArgs(model: string, systemPrompt: string): string[] {
  return [
    "-p",
    "--model",
    model,
    "--effort",
    "low",
    "--system-prompt",
    systemPrompt,
    "--tools",
    "",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--output-format",
    "json",
  ];
}

export async function completeWithClaudeCode(
  run: RunClaude,
  model: string,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  const { system, user } = splitMessages(messages);
  const { code, stdout, stderr } = await run(
    claudeArgs(model, system),
    user,
    signal,
  );
  let json: unknown = null;
  try {
    json = JSON.parse(stdout);
  } catch {}
  const parsed = resultSchema.safeParse(json);
  if (!parsed.success) {
    const detail = lastLine(stderr) || lastLine(stdout) || `exit code ${code}`;
    throw new Error(`Claude Code failed: ${detail}`);
  }
  if (parsed.data.is_error) {
    const detail = parsed.data.result?.trim() || parsed.data.subtype || "unknown error";
    throw new Error(`Claude Code failed: ${detail.slice(0, 300)}`);
  }
  return parsed.data.result ?? "";
}
