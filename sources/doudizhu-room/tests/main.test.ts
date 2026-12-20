import { expect, test } from "bun:test";
import { FakeRoomHub } from "./helpers/fake_room.ts";

test("browser bootstrap uses the injected UnderSiliconRoom interface", async () => {
  document.body.innerHTML = '<main id="app" aria-label="斗地主"></main>';
  Object.assign(window, { UnderSiliconRoom: new FakeRoomHub().client("P1") });

  const { bootstrap } = await import("../src/main.ts");
  const runtime = bootstrap();

  expect(runtime).not.toBeNull();
  expect(document.querySelector('[data-action="create"]')).not.toBeNull();
  expect(document.querySelector('form[data-action="join"]')).not.toBeNull();
  await runtime?.destroy();
});
