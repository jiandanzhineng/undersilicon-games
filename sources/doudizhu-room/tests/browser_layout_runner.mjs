import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [screenshotRoot, packageRoot, executablePath] = process.argv.slice(2);
if (!screenshotRoot || !packageRoot || !executablePath) throw new Error("Missing runner arguments");

const html = '<!doctype html><html><head><meta charset="utf-8">'
  + '<meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<link rel="stylesheet" href="/styles.css"></head>'
  + '<body><main id="app"></main><script src="/fixture.js"></script></body></html>';
const files = {
  "/styles.css": {
    body: await readFile(join(packageRoot, "static", "styles.css")),
    type: "text/css",
  },
  "/fixture.js": {
    body: await readFile(join(screenshotRoot, "fixture.js")),
    type: "text/javascript",
  },
};
const server = createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  const file = files[path];
  response.writeHead(200, { "content-type": file?.type ?? "text/html" });
  response.end(file?.body ?? html);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (!address || typeof address === "string") throw new Error("Browser server failed");

const cases = [
  { state: "waiting", name: "portrait", width: 390, height: 844 },
  { state: "waiting", name: "landscape", width: 844, height: 390 },
  { state: "waiting", name: "desktop", width: 1280, height: 800 },
  { state: "idle", name: "portrait", width: 390, height: 844 },
  { state: "executing", name: "landscape", width: 844, height: 390 },
  { state: "terminal", name: "desktop", width: 1280, height: 800 },
];

async function inspectLayout(page, mode) {
  return page.evaluate((state) => {
    const selectors = state === "waiting"
      ? [".game-title", ".waiting-status", ".waiting-actions"]
      : [".room-header", ".seats", ".table-center", ".hand-zone", ".game-controls"];
    const entries = selectors.map((selector) => {
      const element = document.querySelector(selector);
      return { selector, element, rect: element.getBoundingClientRect() };
    });
    const clippedRegions = entries.filter(({ element, rect }) =>
      rect.width <= 0 || rect.height <= 0 || rect.left < -0.5 || rect.top < -0.5
      || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5
      || element.scrollWidth > element.clientWidth + 1
      || element.scrollHeight > element.clientHeight + 1
    ).map(({ selector }) => selector);
    const overlaps = [];
    for (let left = 0; left < entries.length; left++) {
      for (let right = left + 1; right < entries.length; right++) {
        const a = entries[left];
        const b = entries[right];
        const width = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const height = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (width > 1 && height > 1) overlaps.push(`${a.selector}:${b.selector}`);
      }
    }
    const clippedText = (selector) => [...document.querySelectorAll(selector)]
      .filter((element) => !element.textContent?.trim()
        || element.scrollWidth > element.clientWidth + 1
        || element.scrollHeight > element.clientHeight + 1)
      .map((_, index) => `${selector}:${index}`);
    const resultElement = document.querySelector(
      state === "waiting" ? "[data-member-count]" : "[data-result]",
    );
    const resultRect = resultElement?.getBoundingClientRect();
    return {
      bodyHorizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1
        || document.body.scrollWidth > innerWidth + 1,
      clippedRegions,
      overlaps,
      emptyOrClippedButtons: clippedText("button"),
      emptyOrClippedCards: clippedText(".playing-card"),
      resultVisible: Boolean(resultElement?.textContent?.trim() && resultRect
        && resultRect.width > 0 && resultRect.height > 0
        && resultRect.left >= 0 && resultRect.right <= innerWidth
        && resultRect.top >= 0 && resultRect.bottom <= innerHeight),
    };
  }, mode);
}

const results = [];
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true, timeout: 20_000 });
  const page = await browser.newPage();
  for (const item of cases) {
    await page.setViewportSize({ width: item.width, height: item.height });
    await page.goto(`http://127.0.0.1:${address.port}/?state=${item.state}`);
    await page.locator(item.state === "waiting" ? ".waiting-room" : ".game-shell").waitFor();
    const result = await inspectLayout(page, item.state);
    const screenshot = `${item.state}-${item.name}-${item.width}x${item.height}.png`;
    await page.screenshot({ path: join(screenshotRoot, screenshot), fullPage: true });
    results.push({ state: item.state, viewport: `${item.width}x${item.height}`,
      screenshot, ...result });
  }
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
process.stdout.write(JSON.stringify(results));
