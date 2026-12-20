import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);
const source = (name: string) => Bun.file(new URL(`static/${name}`, root));

const hash = async (file: string) =>
  new Bun.CryptoHasher("sha256")
    .update(await Bun.file(file).arrayBuffer())
    .digest("hex");

test("build replaces stale output with a deterministic complete package", async () => {
  const parent = await mkdtemp(join(tmpdir(), "doudizhu-build-test-"));
  const target = join(parent, "doudizhu-room");
  try {
    await mkdir(target, { recursive: true });
    await writeFile(`${target}/stale.js`, "stale");

    const { buildGame } = await import("../scripts/build.ts");
    await buildGame(target);

    expect((await readdir(target)).sort()).toEqual(["game.js", "index.html", "styles.css"]);
    expect(await Bun.file(`${target}/index.html`).arrayBuffer()).toEqual(
      await source("index.html").arrayBuffer(),
    );
    expect(await Bun.file(`${target}/styles.css`).arrayBuffer()).toEqual(
      await source("styles.css").arrayBuffer(),
    );

    const firstHash = await hash(`${target}/game.js`);
    expect(await Bun.file(`${target}/game.js`).text()).toContain("doudizhu-room");
    await buildGame(target);
    expect(await hash(`${target}/game.js`)).toBe(firstHash);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
