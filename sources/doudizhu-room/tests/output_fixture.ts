import { cp, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export async function withRestoredOutput(
  output: string,
  run: (output: string) => Promise<void>,
) {
  const backup = await mkdtemp(join(tmpdir(), "doudizhu-output-"));
  const backupOutput = join(backup, "output");
  const hadOutput = existsSync(output);

  if (hadOutput) await cp(output, backupOutput, { recursive: true });

  try {
    await run(output);
  } finally {
    try {
      await rm(output, { recursive: true, force: true });
    } finally {
      try {
        if (hadOutput) await cp(backupOutput, output, { recursive: true });
      } finally {
        await rm(backup, { recursive: true, force: true });
      }
    }
  }
}
