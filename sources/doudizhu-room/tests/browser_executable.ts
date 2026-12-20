import { posix, win32 } from "node:path";

export const BROWSER_EXECUTABLE_ENV = "DOUDIZHU_BROWSER_EXECUTABLE";

type BrowserEnvironment = Record<string, string | undefined>;

export interface BrowserDiscoveryOptions {
  readonly platform: NodeJS.Platform;
  readonly env: BrowserEnvironment;
  readonly exists: (path: string) => boolean;
}

export function browserCandidates(
  platform: NodeJS.Platform,
  env: BrowserEnvironment,
): string[] {
  if (platform === "win32") {
    const roots = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]
      .filter((value): value is string => Boolean(value));
    const candidates = roots.flatMap((root) => [
      win32.join(root, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    ]);
    if (env.LOCALAPPDATA) candidates.push(
      win32.join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe"),
    );
    return [...new Set(candidates)];
  }
  if (platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
    if (env.HOME) candidates.push(
      posix.join(env.HOME, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    );
    return candidates;
  }
  return [
    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium",
    "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable",
  ];
}

export function discoverBrowserExecutable(
  options: BrowserDiscoveryOptions,
): string | undefined {
  const explicit = options.env[BROWSER_EXECUTABLE_ENV]?.trim();
  if (explicit) {
    if (!options.exists(explicit)) {
      throw new Error(`${BROWSER_EXECUTABLE_ENV} does not exist: ${explicit}`);
    }
    return explicit;
  }
  return browserCandidates(options.platform, options.env).find(options.exists);
}
