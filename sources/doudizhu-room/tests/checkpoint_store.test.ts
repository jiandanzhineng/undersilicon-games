import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { IndexedDbHostCheckpointStore } from "../src/checkpoint_store.ts";
import type { HostCheckpoint } from "../src/host.ts";

const checkpoint = { version: 1, marker: "private-host-state" } as unknown as HostCheckpoint;

test("IndexedDB checkpoints are isolated by room session and host", async () => {
  const factory = new IDBFactory();
  const databaseName = `checkpoint-${crypto.randomUUID()}`;
  const first = new IndexedDbHostCheckpointStore({
    roomSessionId: "room-1:7", hostUserId: "host-a", factory, databaseName,
  });
  const same = new IndexedDbHostCheckpointStore({
    roomSessionId: "room-1:7", hostUserId: "host-a", factory, databaseName,
  });
  const otherHost = new IndexedDbHostCheckpointStore({
    roomSessionId: "room-1:7", hostUserId: "host-b", factory, databaseName,
  });

  await first.save(checkpoint);

  expect(await same.load()).toEqual(checkpoint);
  expect(await otherHost.load()).toBeNull();
  await same.clear();
  expect(await first.load()).toBeNull();
});

test("IndexedDB failures surface as stable checkpoint errors", async () => {
  const factory = { open: () => { throw new Error("denied"); } } as unknown as IDBFactory;
  const store = new IndexedDbHostCheckpointStore({
    roomSessionId: "room-1:7", hostUserId: "host-a", factory,
  });

  await expect(store.load()).rejects.toThrow("Checkpoint storage unavailable");
  await expect(store.save(checkpoint)).rejects.toThrow("Checkpoint storage unavailable");
  await expect(store.clear()).rejects.toThrow("Checkpoint storage unavailable");
});
