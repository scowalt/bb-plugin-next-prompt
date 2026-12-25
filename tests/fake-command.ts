import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs `body` with a shell script named `name` first on PATH. */
export async function withFakeCommand(
  name: string,
  script: string,
  body: () => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `fake-${name}-`));
  const path = process.env.PATH;
  try {
    await writeFile(join(dir, name), `#!/bin/sh\n${script}\n`);
    await chmod(join(dir, name), 0o755);
    process.env.PATH = `${dir}:${path}`;
    await body();
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
}
