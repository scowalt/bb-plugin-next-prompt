import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type ChatMessage, splitMessages } from "./harness.ts";
import { type ProcessResult, lastLine, runProcess } from "./process.ts";
import type { TokenUsage } from "./usage.ts";

export const DEFAULT_ANTIGRAVITY_MODEL = "gemini-helium-medium";
export const FALLBACK_ANTIGRAVITY_MODEL = "gemini-helium-medium";
export const DEFAULT_AI_SERVICE_MODEL = "gemini-helium-low";
const AGENT = "next-prompt";
const DATA_DIR = join(".gemini", "antigravity-cli");
const TOKEN_FILE = "antigravity-oauth-token";

const signInPath = () => join(homedir(), DATA_DIR, TOKEN_FILE);

export type HasAgySignIn = () => Promise<boolean>;

export const hasAgySignIn: HasAgySignIn = () =>
  access(signInPath()).then(
    () => true,
    () => false,
  );

export interface AgyRequest {
  model: string;
  systemPrompt: string;
  stdin: string;
}

export type RunAgy = (
  request: AgyRequest,
  signal: AbortSignal,
) => Promise<ProcessResult>;

const resultEventSchema = z.object({
  event: z.literal("result"),
  result: z.object({
    status: z.string(),
    response: z.string().optional(),
    error: z.string().optional(),
    usage: z
      .object({ input_tokens: z.number(), output_tokens: z.number() })
      .optional()
      .catch(undefined),
  }),
});

/** An agent without agy's default system prompt and tools, which cost about 12,000 tokens a run. */
function agentFile(systemPrompt: string): string {
  return `---
name: ${AGENT}
description: Writes short text for bb.
excludeDefaultComponents: true
tools: []
---
${systemPrompt}
`;
}

/**
 * Runs `agy` in a throwaway home that holds only the sign-in and the agent
 * file, so the user's rules, hooks and plugins stay out of the prompt and no
 * conversation is left behind.
 */
export const runAgy: RunAgy = async ({ model, systemPrompt, stdin }, signal) => {
  const home = await mkdtemp(join(tmpdir(), "next-prompt-agy-"));
  try {
    const agents = join(home, ".gemini", "config", "agents");
    await mkdir(agents, { recursive: true });
    await mkdir(join(home, DATA_DIR), { recursive: true });
    await writeFile(join(agents, `${AGENT}.md`), agentFile(systemPrompt));
    await symlink(signInPath(), join(home, DATA_DIR, TOKEN_FILE));
    return await runProcess({
      command: "agy",
      args: [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--agent",
        AGENT,
        "--model",
        model,
      ],
      stdin,
      signal,
      missing:
        "Antigravity is not installed on the bb server: install `agy` and sign in with `agy login`",
      cwd: home,
      env: { ...process.env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
};

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export async function completeWithAntigravity(
  run: RunAgy,
  model: string,
  messages: readonly ChatMessage[],
  signal: AbortSignal,
  onUsage: (tokens: TokenUsage) => void = () => {},
): Promise<string> {
  const { system, user } = splitMessages(messages);
  const { code, stdout, stderr } = await run(
    {
      model,
      systemPrompt: system,
      stdin: `${JSON.stringify({ event: "user", message: { content: user } })}\n`,
    },
    signal,
  );
  const result = stdout
    .split("\n")
    .map((line) => resultEventSchema.safeParse(parseLine(line)))
    .reverse()
    .find((parsed) => parsed.success)?.data.result;
  if (result?.usage) {
    onUsage({
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
    });
  }
  if (result?.status === "SUCCESS") return result.response ?? "";
  const detail =
    result?.error?.trim().split("\n")[0] ||
    lastLine(stderr) ||
    result?.status ||
    `exit code ${code}`;
  const hint = /\bauthenticat|\binvalid_grant\b/iu.test(detail)
    ? ". Run `agy login` on the bb server"
    : "";
  throw new Error(`Antigravity failed: ${detail.slice(0, 300)}${hint}`);
}
