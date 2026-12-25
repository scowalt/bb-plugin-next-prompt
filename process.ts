import { spawn } from "node:child_process";

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ProcessRequest {
  command: string;
  args: readonly string[];
  stdin: string;
  signal: AbortSignal;
  /** The error when `command` is not on PATH. */
  missing: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** Runs a command to its exit. An abort kills it and rejects once it is gone. */
export function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  const { command, args, stdin, signal, missing, cwd, env } = request;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      signal,
      cwd,
      env,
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
      if (error.code === "ENOENT") reject(new Error(missing));
      else if (child.pid === undefined) reject(error);
      else child.once("exit", () => reject(error));
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

export function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
}
