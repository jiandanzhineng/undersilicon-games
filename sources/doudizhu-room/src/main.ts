import { DoudizhuRuntime, type UnderSiliconRoomApi } from "./runtime.ts";
import type { DeviceApi } from "./punishment.ts";

declare global {
  interface Window {
    UnderSiliconRoom?: UnderSiliconRoomApi;
    DeviceAPI?: DeviceApi & { ready?: Promise<unknown> };
  }
}

let runtime: DoudizhuRuntime | null = null;

export function bootstrap(): DoudizhuRuntime | null {
  if (runtime) return runtime;
  const root = document.querySelector<HTMLElement>("#app");
  if (!root || !window.UnderSiliconRoom) return null;
  runtime = new DoudizhuRuntime({
    root,
    room: window.UnderSiliconRoom,
    deviceApi: window.DeviceAPI,
  });
  runtime.start();
  return runtime;
}

async function boot(): Promise<void> {
  // 等 DeviceAPI 握手完成，本地参数（电压、时长、间隔）才可读。
  try { await window.DeviceAPI?.ready; } catch { /* 无设备时照常进入，惩罚会跳过。 */ }
  bootstrap();
}

void boot();
