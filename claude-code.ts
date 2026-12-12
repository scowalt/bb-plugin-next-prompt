import { spawn } from "node:child_process";
import { z } from "zod";
import type { ChatMessage } from "./harness.ts";

export const DEFAULT_CLAUDE_CODE_MODEL = "sonnet";

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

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
  new Promise((resolve, reject) => {
    const child = spawn("claude", args, {
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "ENOENT"
          ? new Error(
              "Claude Code is not installed on the bb server: install `claude` and sign in to your subscription",
            )
          : error,
      );
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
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

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
}

export async function completeWithClaudeCode(
  run: RunClaude,
  model: string,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
): Promise<string> {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  const user = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join("\n\n");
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
