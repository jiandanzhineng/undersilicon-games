export const paths = {
  backup: "/games/.backup-1",
  output: "/games/doudizhu-room",
  parent: "/games",
  staging: "/games/.staging-1",
};

export function createOperations(failures: string[] = []) {
  const entries = new Set([paths.output, paths.staging]);
  const calls: string[] = [];
  const shouldFail = (operation: string) => failures.includes(operation);

  return {
    calls,
    entries,
    operations: {
      exists: (path: string) => entries.has(path),
      makeTemporaryDirectory: async () => paths.backup,
      remove: async (path: string) => {
        calls.push(`remove:${path}`);
        if (shouldFail(`remove:${path}`)) throw new Error(`remove ${path}`);
        for (const entry of entries) if (entry.startsWith(path)) entries.delete(entry);
      },
      rename: async (from: string, to: string) => {
        const operation = `rename:${from}->${to}`;
        calls.push(operation);
        if (shouldFail(operation)) throw new Error(operation);
        entries.delete(from);
        entries.add(to);
      },
    },
  };
}
