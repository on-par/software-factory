import { describe, expect, it } from 'vitest';

import { createInMemoryReader } from './memory.js';
import type { DegradeEvent } from './reader.js';

const FIXTURE = {
  'README.md': 'root readme',
  'docs/adr/README.md': 'adr readme',
  'docs/adr/0001-x.md': 'adr one',
  'src/index.ts': 'export {};',
};

function observed(tree: Record<string, string> = FIXTURE) {
  const events: DegradeEvent[] = [];
  return { events, reader: createInMemoryReader(tree, { onDegrade: events.push.bind(events) }) };
}

describe('createInMemoryReader', () => {
  it('normalizes keys and skips unusable ones', async () => {
    const reader = createInMemoryReader({
      './README.md': 'hello',
      '../escape': 'nope',
      '': 'root, dropped',
    });
    expect(await reader.readFile('README.md')).toEqual({ path: 'README.md', text: 'hello', size: 5 });
    expect(await reader.exists('../escape')).toBe(false);
  });

  it.each([
    ['readFile', 'docs/adr', undefined, 'wrong-type'],
    ['readFile', '../escape', undefined, 'invalid-path'],
    ['readDir', 'README.md', [], 'wrong-type'],
    ['readDir', 'nope', [], 'not-found'],
    ['readDir', '../escape', [], 'invalid-path'],
    ['exists', '../escape', false, 'invalid-path'],
  ] as const)('%s(%s) degrades', async (operation, path, expected, reason) => {
    const { events, reader } = observed();
    expect(await reader[operation](path)).toEqual(expected);
    expect(events).toEqual([{ operation, path, reason }]);
  });

  it('dedupes a child seen as both a file and a directory prefix, preferring dir', async () => {
    const collision = createInMemoryReader({ 'dir/x': 'a file at dir/x', 'dir/x/y': 'a nested file' });
    expect(await collision.readDir('dir')).toEqual([{ name: 'x', path: 'dir/x', type: 'dir' }]);
  });

  it('lists an empty tree root with no event', async () => {
    const { events, reader } = observed({});
    expect(await reader.readDir('')).toEqual([]);
    expect(events).toEqual([]);
  });

  it('exists is true for the root', async () => {
    expect(await createInMemoryReader(FIXTURE).exists('')).toBe(true);
  });

  it('does not reject when onDegrade throws', async () => {
    const reader = createInMemoryReader(FIXTURE, {
      onDegrade: () => {
        throw new Error('observer exploded');
      },
    });
    await expect(reader.readFile('nope.md')).resolves.toBeUndefined();
  });
});
