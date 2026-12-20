import { join } from "node:path";

export interface FileOperations {
  exists(path: string): boolean;
  makeTemporaryDirectory(parent: string, prefix: string): Promise<string>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

interface PublishOptions {
  output: string;
  parent: string;
  staging: string;
  operations: FileOperations;
  validate?: (staging: string) => Promise<void>;
}

function cleanupError(message: string, error: unknown, backup: string) {
  return new AggregateError([error], `${message}; backup retained at ${backup}`);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function publishOutput({
  output,
  parent,
  staging,
  operations,
  validate = async () => {},
}: PublishOptions) {
  await validate(staging);

  const backupRoot = await operations.makeTemporaryDirectory(parent, ".doudizhu-room-backup-");
  const backup = join(backupRoot, "previous");
  let oldOutputMoved = false;

  try {
    if (operations.exists(output)) {
      await operations.rename(output, backup);
      oldOutputMoved = true;
    }
    await operations.rename(staging, output);
  } catch (publishError) {
    if (!oldOutputMoved) {
      await operations.remove(backupRoot);
      throw publishError;
    }

    try {
      await operations.rename(backup, output);
    } catch (restoreError) {
      throw new AggregateError(
        [publishError, restoreError],
        `Failed to publish (${errorMessage(publishError)}) and restore (${errorMessage(restoreError)}); backup retained at ${backup}`,
      );
    }

    try {
      await operations.remove(backupRoot);
    } catch (cleanupFailure) {
      throw cleanupError(
        "Failed to clean restored Dou Dizhu output backup",
        cleanupFailure,
        backup,
      );
    }

    throw publishError;
  }

  try {
    await operations.remove(backupRoot);
  } catch (cleanupFailure) {
    throw cleanupError(
      "Published Dou Dizhu output but failed to clean previous output backup",
      cleanupFailure,
      backup,
    );
  }
}
