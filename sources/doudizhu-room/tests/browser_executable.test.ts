import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  BROWSER_EXECUTABLE_ENV,
  browserCandidates,
  discoverBrowserExecutable,
} from "./browser_executable.ts";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { scripts: Record<string, string> };

test("explicit browser executable takes precedence and invalid paths fail clearly", () => {
  const env = { DOUDIZHU_BROWSER_EXECUTABLE: "/custom/chrome" };
  expect(discoverBrowserExecutable({
    platform: "linux", env, exists: (path) => path === "/custom/chrome",
  })).toBe("/custom/chrome");
  expect(() => discoverBrowserExecutable({
    platform: "linux", env, exists: () => false,
  })).toThrow(`${BROWSER_EXECUTABLE_ENV} does not exist: /custom/chrome`);
});

test("browser candidates cover Windows local installs, Linux, and macOS", () => {
  const windows = browserCandidates("win32", {
    ProgramFiles: "C:\\Programs", LOCALAPPDATA: "C:\\Local",
  });
  expect(windows).toContain("C:\\Programs\\Google\\Chrome\\Application\\chrome.exe");
  expect(windows).toContain("C:\\Local\\Microsoft\\Edge\\Application\\msedge.exe");

  expect(browserCandidates("linux", {})).toContain("/usr/bin/chromium");
  expect(browserCandidates("darwin", { HOME: "/Users/test" })).toContain(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
});

test("missing optional browser returns undefined and a dedicated command is packaged", () => {
  expect(discoverBrowserExecutable({
    platform: "linux", env: {}, exists: () => false,
  })).toBeUndefined();
  expect(packageJson.scripts["test:browser"]).toBe("bun scripts/test_browser.ts");
});
