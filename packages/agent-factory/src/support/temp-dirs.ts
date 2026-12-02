import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function createTempDirs(root: string = tmpdir()) {
  const created = new Set<string>();
  const makeSync = (prefix: string): string => {
    const dir = mkdtempSync(join(root, prefix));
    created.add(dir);
    return dir;
  };
  return {
    makeSync,
    make: (prefix: string): Promise<string> => Promise.resolve(makeSync(prefix)),
    cleanup: (): Promise<void> => {
      for (const dir of created) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      created.clear();
      return Promise.resolve();
    },
  };
}
