import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BROWSER_EXECUTABLE_ENV,
  discoverBrowserExecutable,
} from "./browser_executable.ts";

const executablePath = discoverBrowserExecutable({
  platform: process.platform,
  env: process.env,
  exists: existsSync,
});
const missingBrowser = `No Chrome/Chromium/Edge executable found. Set ${BROWSER_EXECUTABLE_ENV}`;
if (!executablePath) {
  if (process.env.DOUDIZHU_BROWSER_REQUIRED === "1") throw new Error(missingBrowser);
  console.warn(`[browser-layout] SKIP: ${missingBrowser}`);
}
const browserTest = executablePath ? test : test.skip;
const packageRoot = new URL("../", import.meta.url);
const screenshotRoot = fileURLToPath(
  new URL("../../../tmp/doudizhu-shots/", import.meta.url),
);

type LayoutResult = {
  state: "waiting" | "idle" | "executing" | "terminal";
  viewport: string;
  screenshot: string;
  bodyHorizontalOverflow: boolean;
  clippedRegions: string[];
  overlaps: string[];
  emptyOrClippedButtons: string[];
  emptyOrClippedCards: string[];
  resultVisible: boolean;
};

browserTest("waiting and punishment layouts fit real Chrome viewports", async () => {
  await rm(screenshotRoot, { recursive: true, force: true });
  await mkdir(screenshotRoot, { recursive: true });
  const bundle = await Bun.build({
    entrypoints: [fileURLToPath(new URL("tests/browser_fixture.ts", packageRoot))],
    outdir: screenshotRoot,
    naming: "fixture.js",
    target: "browser",
    format: "iife",
  });
  expect(bundle.success).toBe(true);
  const child = Bun.spawn([
    "node",
    fileURLToPath(new URL("browser_layout_runner.mjs", import.meta.url)),
    screenshotRoot,
    fileURLToPath(packageRoot),
    executablePath!,
  ], { stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<number>((resolve) => {
    timer = setTimeout(() => {
      child.kill();
      resolve(124);
    }, 45_000);
  });
  const exitCode = await Promise.race([child.exited, timeout]);
  if (timer) clearTimeout(timer);
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  expect(exitCode, stderr || stdout).toBe(0);
  const results = JSON.parse(stdout) as LayoutResult[];
  expect(results).toHaveLength(6);
  for (const result of results) {
    expect(result.bodyHorizontalOverflow, `${result.viewport} ${result.state}`).toBe(false);
    expect(result.clippedRegions, `${result.viewport} ${result.state}`).toEqual([]);
    expect(result.overlaps, `${result.viewport} ${result.state}`).toEqual([]);
    expect(result.emptyOrClippedButtons, `${result.viewport} ${result.state}`).toEqual([]);
    expect(result.emptyOrClippedCards, `${result.viewport} ${result.state}`).toEqual([]);
    expect(result.resultVisible, `${result.viewport} ${result.state}`).toBe(true);
    expect(existsSync(join(screenshotRoot, result.screenshot))).toBe(true);
  }
}, 50_000);
