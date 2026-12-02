import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FsDirent, FsLike, FsStatLike } from './fs.js';
import { createFsReader } from './fs.js';
import type { DegradeEvent } from './reader.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'repo-context-fs-test-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const unused = (): Promise<never> => Promise.reject(new Error('unused'));
const errno = (code: string): Error => Object.assign(new Error(code), { code });
const fileStat: FsStatLike = { isDirectory: () => false, isFile: () => true, size: 1 };
const dirStat: FsStatLike = { isDirectory: () => true, isFile: () => false, size: 0 };

function fakeFs(overrides: Partial<FsLike>): FsLike {
  return { stat: unused, readdir: unused, readFile: unused, realpath: (p) => Promise.resolve(p), ...overrides };
}

function setup(options: { fs?: FsLike; maxFileBytes?: number } = {}) {
  const events: DegradeEvent[] = [];
  const reader = createFsReader({ root, ...options, onDegrade: (event) => events.push(event) });
  return { events, reader };
}

describe('createFsReader degrade paths', () => {
  it.each([
    ['readFile', '../outside.md', undefined],
    ['readDir', '../outside', []],
    ['exists', '../outside.md', false],
  ] as const)('%s of %s escaping the root degrades to invalid-path', async (operation, path, expected) => {
    const { events, reader } = setup();
    expect(await reader[operation](path)).toEqual(expected);
    expect(events).toEqual([{ operation, path, reason: 'invalid-path' }]);
  });

  it('a symlink inside the root pointing outside it degrades to invalid-path', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'repo-context-fs-outside-'));
    await writeFile(join(outsideDir, 'secret.md'), 'secret');
    await symlink(join(outsideDir, 'secret.md'), join(root, 'escape.md'));
    const { events, reader } = setup();

    expect(await reader.readFile('escape.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'escape.md', reason: 'invalid-path' }]);

    await rm(outsideDir, { recursive: true, force: true });
  });

  it('a file larger than maxFileBytes degrades to too-large', async () => {
    await writeFile(join(root, 'big.md'), '0123456789');
    const { events, reader } = setup({ maxFileBytes: 4 });

    expect(await reader.readFile('big.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'big.md', reason: 'too-large' }]);
  });

  it('a file containing a NUL byte degrades to unsupported-content', async () => {
    await writeFile(join(root, 'binary.md'), Buffer.from('abc\u0000def'));
    const { events, reader } = setup();

    expect(await reader.readFile('binary.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'binary.md', reason: 'unsupported-content' }]);
  });

  it.each([
    [errno('EACCES'), 'unauthorized'],
    [errno('ELOOP'), 'invalid-path'],
    [new Error('boom'), 'invalid-response'],
  ])('classifies an injected stat error %s as %s', async (failure, reason) => {
    const { events, reader } = setup({ fs: fakeFs({ stat: () => Promise.reject(failure) }) });

    expect(await reader.readFile('anything.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'anything.md', reason }]);
  });

  it('exists on a missing path is false with no degrade event', async () => {
    const { events, reader } = setup();

    expect(await reader.exists('nope.md')).toBe(false);
    expect(events).toEqual([]);
  });

  it('exists on an EACCES path is false with a degrade event', async () => {
    const { events, reader } = setup({ fs: fakeFs({ realpath: () => Promise.reject(errno('EACCES')) }) });

    expect(await reader.exists('anything.md')).toBe(false);
    expect(events).toEqual([{ operation: 'exists', path: 'anything.md', reason: 'unauthorized' }]);
  });

  it('a throwing onDegrade observer does not make readFile throw', async () => {
    const reader = createFsReader({
      root,
      onDegrade: () => {
        throw new Error('observer boom');
      },
    });

    await expect(reader.readFile('nope.md')).resolves.toBeUndefined();
  });

  it('readDir lists symlinks by their target type', async () => {
    await mkdir(join(root, 'dir'));
    await mkdir(join(root, 'target'));
    await writeFile(join(root, 'dir', 'real.md'), 'real');
    await symlink(join(root, 'dir', 'real.md'), join(root, 'dir', 'link.md'));
    await symlink(join(root, 'target'), join(root, 'dir', 'link-dir'));

    expect(await createFsReader({ root }).readDir('dir')).toEqual([
      { name: 'link-dir', path: 'dir/link-dir', type: 'dir' },
      { name: 'link.md', path: 'dir/link.md', type: 'file' },
      { name: 'real.md', path: 'dir/real.md', type: 'file' },
    ]);
  });

  it('degrades to not-found when the root itself cannot be realpath-ed', async () => {
    const realpath = (p: string): Promise<string> =>
      p === root ? Promise.reject(new Error('root gone')) : Promise.resolve(p);
    const { events, reader } = setup({ fs: fakeFs({ realpath }) });

    expect(await reader.exists('file.md')).toBe(false);
    expect(events).toEqual([]);
  });

  it('readFile of a special file (neither directory nor regular file) degrades to wrong-type', async () => {
    const specialStat: FsStatLike = { isDirectory: () => false, isFile: () => false, size: 0 };
    const { events, reader } = setup({ fs: fakeFs({ stat: () => Promise.resolve(specialStat) }) });

    expect(await reader.readFile('device')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'device', reason: 'wrong-type' }]);
  });

  it('readFile degrades when fs.readFile itself throws', async () => {
    const fs = fakeFs({ stat: () => Promise.resolve(fileStat), readFile: () => Promise.reject(errno('EACCES')) });
    const { events, reader } = setup({ fs });

    expect(await reader.readFile('file.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'file.md', reason: 'unauthorized' }]);
  });

  it('readDir of a missing directory degrades to not-found and returns empty', async () => {
    const { events, reader } = setup();

    expect(await reader.readDir('nope')).toEqual([]);
    expect(events).toEqual([{ operation: 'readDir', path: 'nope', reason: 'not-found' }]);
  });

  it.each([
    ['fs.stat', fakeFs({ stat: () => Promise.reject(errno('EACCES')) })],
    ['fs.readdir', fakeFs({ stat: () => Promise.resolve(dirStat), readdir: () => Promise.reject(errno('EACCES')) })],
  ])('readDir degrades when %s throws', async (_label, fs) => {
    const { events, reader } = setup({ fs });

    expect(await reader.readDir('dir')).toEqual([]);
    expect(events).toEqual([{ operation: 'readDir', path: 'dir', reason: 'unauthorized' }]);
  });

  it('readDir skips a dirent whose fallback stat throws', async () => {
    const brokenDirent: FsDirent = { name: 'broken', isDirectory: () => false, isFile: () => false };
    const fs = fakeFs({
      stat: (p) => (p === root ? Promise.resolve(dirStat) : Promise.reject(new Error('gone'))),
      readdir: () => Promise.resolve([brokenDirent]),
    });

    expect(await createFsReader({ root, fs }).readDir('')).toEqual([]);
  });
});
