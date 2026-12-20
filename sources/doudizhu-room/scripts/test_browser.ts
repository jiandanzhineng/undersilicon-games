import { resolve } from "node:path";

const packageRoot = resolve(import.meta.dir, "..");
const child = Bun.spawn([
  process.execPath,
  "test",
  "tests/browser_layout.test.ts",
], {
  cwd: packageRoot,
  env: { ...process.env, DOUDIZHU_BROWSER_REQUIRED: "1" },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});

process.exit(await child.exited);
