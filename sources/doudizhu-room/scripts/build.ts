import { existsSync } from "node:fs";
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { publishOutput } from "./publish.ts";

const packageRoot = new URL("../", import.meta.url);
const defaultOutputRoot = fileURLToPath(
  new URL("../../../games/doudizhu-room/", import.meta.url),
);
const expectedFiles = ["game.js", "index.html", "styles.css"];
const operations = {
  exists: existsSync,
  makeTemporaryDirectory: (parent: string, prefix: string) => mkdtemp(join(parent, prefix)),
  remove: (path: string) => rm(path, { recursive: true, force: true }),
  rename,
};

function buildFailure(logs: readonly { message: string }[]) {
  const details = logs.map((log) => log.message).join("\n");
  return new Error(`Dou Dizhu bundle failed${details ? `:\n${details}` : ""}`);
}

async function validateOutput(directory: string) {
  const files = (await readdir(directory)).sort();
  if (JSON.stringify(files) !== JSON.stringify(expectedFiles)) {
    throw new Error(`Unexpected staging output: ${files.join(", ")}`);
  }

  if ((await Bun.file(join(directory, "game.js")).size) === 0) {
    throw new Error("Dou Dizhu bundle produced an empty game.js");
  }
}

export async function buildGame(outputRoot = defaultOutputRoot) {
  const outputParent = dirname(outputRoot);
  const staging = await mkdtemp(join(outputParent, ".doudizhu-room-staging-"));

  try {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL("src/main.ts", packageRoot))],
      outdir: staging,
      naming: "game.js",
      target: "browser",
      format: "iife",
      minify: true,
    });

    if (!result.success) throw buildFailure(result.logs);

    for (const filename of ["index.html", "styles.css"]) {
      await Bun.write(
        join(staging, filename),
        Bun.file(new URL(`static/${filename}`, packageRoot)),
      );
    }

    await publishOutput({
      output: outputRoot,
      parent: outputParent,
      staging,
      operations,
      validate: validateOutput,
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) await buildGame();
