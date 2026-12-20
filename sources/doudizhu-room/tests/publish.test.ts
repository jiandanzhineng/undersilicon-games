import { expect, test } from "bun:test";
import { join } from "node:path";
import { createOperations, paths } from "./publish_fixture.ts";
import { publishOutput } from "../scripts/publish.ts";

const backup = join(paths.backup, "previous");
const moveOld = `rename:${paths.output}->${backup}`;
const publishNew = `rename:${paths.staging}->${paths.output}`;
const restoreOld = `rename:${backup}->${paths.output}`;

test("validation failure preserves the old output", async () => {
  const fixture = createOperations();

  await expect(
    publishOutput({
      ...paths,
      operations: fixture.operations,
      validate: async () => {
        throw new Error("invalid staging");
      },
    }),
  ).rejects.toThrow("invalid staging");

  expect(fixture.entries).toEqual(new Set([paths.output, paths.staging]));
  expect(fixture.calls).toEqual([]);
});

test("failure moving output to backup preserves old output", async () => {
  const fixture = createOperations([moveOld]);

  await expect(publishOutput({ ...paths, operations: fixture.operations })).rejects.toThrow(moveOld);
  expect(fixture.entries.has(paths.output)).toBe(true);
  expect(fixture.entries.has(backup)).toBe(false);
});

test("failed publish restores the old output", async () => {
  const fixture = createOperations([publishNew]);

  await expect(publishOutput({ ...paths, operations: fixture.operations })).rejects.toThrow(publishNew);
  expect(fixture.entries.has(paths.output)).toBe(true);
  expect(fixture.entries.has(backup)).toBe(false);
  expect(fixture.calls).toContain(restoreOld);
});

test("failed publish and restore retains the backup with both diagnostics", async () => {
  const fixture = createOperations([publishNew, restoreOld]);

  const error = await publishOutput({ ...paths, operations: fixture.operations })
    .then(() => undefined)
    .catch((reason) => reason);

  expect(error).toBeInstanceOf(AggregateError);
  expect(error.message).toContain(publishNew);
  expect(error.message).toContain(restoreOld);
  expect(error.message).toContain(backup);
  expect(fixture.entries.has(paths.output)).toBe(false);
  expect(fixture.entries.has(backup)).toBe(true);
  expect(fixture.calls).not.toContain(`remove:${paths.backup}`);
});

test("backup cleanup failure preserves the published output and backup", async () => {
  const fixture = createOperations([`remove:${paths.backup}`]);

  const error = await publishOutput({ ...paths, operations: fixture.operations })
    .then(() => undefined)
    .catch((reason) => reason);

  expect(error).toBeInstanceOf(AggregateError);
  expect(error.message).toContain(backup);
  expect(fixture.entries.has(paths.output)).toBe(true);
  expect(fixture.entries.has(backup)).toBe(true);
});
