import type { HostCheckpoint, HostCheckpointStore } from "./host.ts";

const STORE_NAME = "host-checkpoints";

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(
      transaction.error ?? new Error("IndexedDB transaction failed"),
    );
    transaction.onabort = () => reject(
      transaction.error ?? new Error("IndexedDB transaction aborted"),
    );
  });
}

export interface IndexedDbHostCheckpointStoreOptions {
  readonly roomSessionId: string;
  readonly hostUserId: string;
  readonly factory?: IDBFactory;
  readonly databaseName?: string;
}

export class IndexedDbHostCheckpointStore implements HostCheckpointStore {
  constructor(private readonly options: IndexedDbHostCheckpointStoreOptions) {}

  private get key(): string {
    return JSON.stringify([this.options.roomSessionId, this.options.hostUserId]);
  }

  private async open(): Promise<IDBDatabase> {
    const factory = this.options.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error("IndexedDB is not available");
    const request = factory.open(this.options.databaseName ?? "doudizhu-room", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    return requestResult(request);
  }

  private async operation<T>(run: (database: IDBDatabase) => Promise<T>): Promise<T> {
    let database: IDBDatabase | undefined;
    try {
      database = await this.open();
      return await run(database);
    } catch (cause) {
      throw new Error("Checkpoint storage unavailable", { cause });
    } finally {
      database?.close();
    }
  }

  async load(): Promise<unknown> {
    return this.operation(async (database) => {
      const transaction = database.transaction(STORE_NAME, "readonly");
      const done = transactionDone(transaction);
      const value = await requestResult(transaction.objectStore(STORE_NAME).get(this.key));
      await done;
      return value ?? null;
    });
  }

  async save(checkpoint: HostCheckpoint): Promise<void> {
    await this.operation(async (database) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(transaction);
      await requestResult(transaction.objectStore(STORE_NAME).put(checkpoint, this.key));
      await done;
    });
  }

  async clear(): Promise<void> {
    await this.operation(async (database) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(transaction);
      await requestResult(transaction.objectStore(STORE_NAME).delete(this.key));
      await done;
    });
  }
}
