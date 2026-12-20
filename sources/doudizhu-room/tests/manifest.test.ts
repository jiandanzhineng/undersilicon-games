import { expect, test } from "bun:test";
import { PUNISHMENT_PARAM_LIMITS } from "../src/punishment.ts";

const packageRoot = new URL("../", import.meta.url);
const staticFile = (name: string) => Bun.file(new URL(`static/${name}`, packageRoot));

async function manifest() {
  const html = await staticFile("index.html").text();
  const body = html.match(/id="game-manifest"[^>]*>([\s\S]*?)<\/script>/)![1]!;
  return JSON.parse(body);
}

test("manifest declares room only and local punishment params", async () => {
  const value = await manifest();
  expect(value).toMatchObject({
    id: "doudizhu-room", title: "斗地主", description: "三人在线斗地主", version: "1.1.1",
  });
  expect(value.permissions).toEqual(["room"]);
  expect(value.devices).toEqual([{ id: "punish", capabilities: ["shock"], required: true }]);
  const params = Object.fromEntries(value.params.map((param: any) => [param.key, param]));
  expect(Object.keys(params).sort()).toEqual(
    ["minShockInterval", "shockDuration", "shockIntensity"],
  );
  for (const [key, limits] of Object.entries(PUNISHMENT_PARAM_LIMITS)) {
    expect(params[key]).toMatchObject({ type: "number", device: "punish", ...limits });
  }
});

test("browser entry loads client bridge scripts and local build assets", async () => {
  const html = await staticFile("index.html").text();
  const parsed = document.implementation.createHTMLDocument("Dou Dizhu");
  parsed.documentElement.innerHTML = html;

  const stylesheet = parsed.querySelector('link[rel="stylesheet"]');
  const scripts = [...parsed.querySelectorAll("script[src]")];

  expect(stylesheet?.getAttribute("href")).toBe("styles.css");
  expect(scripts.map((script) => script.getAttribute("src"))).toEqual([
    "/bridge-api/device-api-bridge.js",
    "/bridge-api/room-sdk.js",
    "game.js",
  ]);
  expect(html).not.toContain("_shared");
});
