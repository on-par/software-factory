import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakeOctokit } from '../test-support/index.js';
import { recordArgs } from '../test-support/recorders.js';
import { createTempDirs } from '../harness/temp-dir.js';
import type { DesignArtifact } from '../types/index.js';
import {
  createGithubLaneClaimStalenessProbe,
  LaneFileGuard,
  type LaneFileClaim,
  releaseLaneClaim,
  touchedFilesFrom,
} from './lane-file-guard.js';
import { workKeyFromIssue } from '../work/work-key.js';

const temp = createTempDirs();
afterEach(() => temp.cleanup());

async function tmpFile(): Promise<string> {
  return join(await temp.make('lane-file-guard-test-'), 'lane-files.json');
}

const sig = (file: string) => ({ symbol: 'foo', file, signature: '() => void' });

type Target = DesignArtifact['targetTypes'][number];
const target = (file: string, kind: Target['kind']): Target => ({ name: 'Foo', file, kind });

describe('touchedFilesFrom', () => {
  it.each<[string, Target[], ReturnType<typeof sig>[], string[]]>([
    ['dedups across targetTypes and signatures', [target('src/a.ts', 'changed')], [sig('src/a.ts')], ['src/a.ts']],
    ['excludes kind: read', [target('src/r.ts', 'read')], [], []],
    [
      'includes kind changed or added',
      [target('src/changed.ts', 'changed'), target('src/added.ts', 'added')],
      [],
      ['src/added.ts', 'src/changed.ts'],
    ],
    ['includes every signatures entry', [], [sig('src/sig.ts')], ['src/sig.ts']],
  ])('%s', (_name, targetTypes, signatures, expected) => {
    expect(touchedFilesFrom({ targetTypes, signatures }).sort()).toEqual(expected);
  });
});

describe('LaneFileGuard', () => {
  it.each([
    ['acme/repo', 200, ['src/shared.ts', 'src/other.ts'], { issue: '100', file: 'src/shared.ts' }],
    ['acme/repo', 200, ['src/unrelated.ts'], undefined],
    ['acme/repo', 100, ['src/shared.ts'], undefined],
    ['acme/repo-b', 200, ['src/shared.ts'], undefined],
  ] as const)('findCollision(%s, #%s, %j) against a #100 claim in acme/repo', async (repo, issue, files, expected) => {
    const guard = new LaneFileGuard(await tmpFile());
    await guard.register('acme/repo', workKeyFromIssue(100), ['src/shared.ts']);
    expect(await guard.findCollision(repo, workKeyFromIssue(issue), [...files])).toEqual(expected);
  });

  it('register is a no-op for an empty file set; release frees a path and tolerates no claim', async () => {
    const guard = new LaneFileGuard(await tmpFile());
    await guard.register('acme/repo', workKeyFromIssue(100), []);
    expect(await guard.findCollision('acme/repo', workKeyFromIssue(200), [])).toBeUndefined();
    await guard.register('acme/repo', workKeyFromIssue(100), ['src/shared.ts']);
    await guard.release('acme/repo', workKeyFromIssue(100));
    expect(await guard.findCollision('acme/repo', workKeyFromIssue(200), ['src/shared.ts'])).toBeUndefined();
    await expect(guard.release('acme/repo', workKeyFromIssue(999))).resolves.toBeUndefined();
  });

  it('claimsForIssue reads without writing; releaseIssue removes the issue claims across repos only', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await guard.register('acme/repo', workKeyFromIssue(100), ['src/a.ts']);
    await guard.register('other/repo', workKeyFromIssue(100), ['src/b.ts']);
    await guard.register('acme/repo', workKeyFromIssue(200), ['src/a.ts']);
    const before = await readFile(file, 'utf-8');
    const claims = await guard.claimsForIssue(workKeyFromIssue(100));
    expect(claims.map((c) => c.repo).sort()).toEqual(['acme/repo', 'other/repo']);
    expect(await guard.claimsForIssue(workKeyFromIssue(999))).toEqual([]);
    expect(await readFile(file, 'utf-8')).toBe(before);

    await expect(guard.releaseIssue(workKeyFromIssue(100))).resolves.toBe(true);
    await expect(guard.releaseIssue(workKeyFromIssue(999))).resolves.toBe(false);
    expect(await guard.findCollision('acme/repo', workKeyFromIssue(300), ['src/b.ts'])).toBeUndefined();
    expect(await guard.findCollision('acme/repo', workKeyFromIssue(300), ['src/a.ts'])).toEqual({
      issue: '200',
      file: 'src/a.ts',
    });
  });
});

describe('LaneFileGuard stale claims', () => {
  type Issue = { state: string; labels: Array<string | { name: string }>; title: string };
  type Pr = { state: string; merged_at: string | null };

  async function setup(issue: Issue | Error, prs: Pr[] = []) {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
    const get = vi.fn(async () => {
      if (issue instanceof Error) throw issue;
      return { data: issue };
    });
    const { calls: listCalls, fn: list } = recordArgs(async (_: { head: string; state: string }) => ({ data: prs }));
    const octokit: Pick<Octokit, 'rest'> = Object.assign({} as Octokit, { rest: { issues: { get }, pulls: { list } } });
    const events: Array<[string, string]> = [];
    const log = (type: string, msg: string) => events.push([type, msg]);
    const check = (now?: () => number) =>
      guard.findCollision('acme/repo', workKeyFromIssue(2), ['a.swift'], {
        isStale: createGithubLaneClaimStalenessProbe({ octokit, branchPrefix: 'factory', now }),
        log,
      });
    return { file, guard, listCalls, events, check };
  }

  it('reaps a claim whose holder issue is closed and emits lane_file_claim_reaped (issue-closed)', async () => {
    const { guard, listCalls, events, check } = await setup({ state: 'closed', labels: [], title: 'X' });
    await expect(check()).resolves.toBeUndefined();
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0][0]).toBe('lane_file_claim_reaped');
    expect(events[0][1]).toContain('#1');
    expect(events[0][1]).toContain('issue-closed');
    expect(listCalls).toEqual([]);
  });

  it.each([
    ['2026-01-01T00:00:00Z', 'pr-merged'],
    [null, 'pr-closed'],
  ])('reaps a claim whose holder factory PR is closed (merged_at %s -> %s)', async (merged_at, reason) => {
    const { guard, listCalls, events, check } = await setup({ state: 'open', labels: [], title: 'Do thing' }, [
      { state: 'closed', merged_at },
    ]);
    await expect(check()).resolves.toBeUndefined();
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(events[0][1]).toContain('#1');
    expect(events[0][1]).toContain(reason);
    expect(listCalls[0]?.[0]).toMatchObject({ head: 'acme:factory/1-do-thing', state: 'all' });
  });

  it.each([
    [
      'an open factory:in-progress holder with a closed PR',
      [{ name: 'factory:in-progress' }],
      [{ state: 'closed', merged_at: null }],
    ],
    [
      'a live claim-expires lease',
      [`factory:claim-expires:${Math.floor(Date.now() / 1000) + 3600}`],
      [{ state: 'closed', merged_at: null }],
    ],
    [
      'an open PR',
      [],
      [
        { state: 'open', merged_at: null },
        { state: 'closed', merged_at: null },
      ],
    ],
  ])('keeps a claim for %s', async (_name, labels, prs) => {
    const { guard, events, check } = await setup({ state: 'open', labels, title: 'Do thing' }, prs);
    await expect(check()).resolves.toEqual({ issue: '1', file: 'a.swift' });
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('keeps a claim when no PR is found and the recorded pid is alive', async () => {
    const { file, guard, check } = await setup({ state: 'open', labels: [], title: 'Do thing' }, []);
    expect(JSON.parse(await readFile(file, 'utf-8')).claims['acme/repo#1'].pid).toBe(process.pid);
    await expect(check()).resolves.toEqual({ issue: '1', file: 'a.swift' });
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toHaveLength(1);
  });

  it('keeps a claim, file untouched and no event, when the lookup fails', async () => {
    const { file, events, check } = await setup(new Error('rate limited'));
    const before = await readFile(file, 'utf-8');
    await expect(check()).resolves.toEqual({ issue: '1', file: 'a.swift' });
    expect(await readFile(file, 'utf-8')).toBe(before);
    expect(events).toEqual([]);
  });

  it('reaps a closed claim and still collides with a live one in the same call', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
    await guard.register('acme/repo', workKeyFromIssue(3), ['a.swift']);
    const isStale = async (c: { issue: string }) => (c.issue === '1' ? ('issue-closed' as const) : undefined);
    const events: string[] = [];
    const result = await guard.findCollision('acme/repo', workKeyFromIssue(2), ['a.swift'], {
      isStale,
      log: (type) => events.push(type),
    });
    expect(result).toEqual({ issue: '3', file: 'a.swift' });
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(await guard.claimsForIssue(workKeyFromIssue(3))).toHaveLength(1);
    expect(events).toEqual(['lane_file_claim_reaped']);
  });

  it('keeps the collision when the probe throws', async () => {
    const guard = new LaneFileGuard(await tmpFile());
    await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
    const result = await guard.findCollision('acme/repo', workKeyFromIssue(2), ['a.swift'], {
      isStale: async () => {
        throw new Error('boom');
      },
    });
    expect(result).toEqual({ issue: '1', file: 'a.swift' });
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toHaveLength(1);
  });

  it('does not reap a claim that was re-registered after it was probed', async () => {
    const guard = new LaneFileGuard(await tmpFile());
    await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
    const events: string[] = [];
    const result = await guard.findCollision('acme/repo', workKeyFromIssue(2), ['a.swift'], {
      isStale: async () => {
        await new Promise((r) => setTimeout(r, 5));
        await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
        return 'issue-closed';
      },
      log: (type) => events.push(type),
    });
    expect(result).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('without opts never writes the file', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await guard.register('acme/repo', workKeyFromIssue(1), ['a.swift']);
    const before = await readFile(file, 'utf-8');
    await expect(guard.findCollision('acme/repo', workKeyFromIssue(2), ['a.swift'])).resolves.toEqual({
      issue: '1',
      file: 'a.swift',
    });
    expect(await readFile(file, 'utf-8')).toBe(before);
  });
});

describe('LaneFileGuard.sweepStale', () => {
  async function seed(...issues: number[]) {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    for (const n of issues) await guard.register('acme/repo', workKeyFromIssue(n), [`f${n}.swift`]);
    const events: Array<[string, string]> = [];
    const log = (type: string, msg: string) => events.push([type, msg]);
    return { file, guard, events, log };
  }

  function guardOctokit(issue: { state: string; labels: string[]; title: string }, prs: unknown[] = []) {
    const get = vi.fn(async () => ({ data: issue }));
    const list = vi.fn(async () => ({ data: prs }));
    return fakeOctokit({ 'issues.get': get, 'pulls.list': list }).octokit as Pick<Octokit, 'rest'>;
  }

  it.each([
    [
      { state: 'open', labels: [], title: 'Do thing' },
      [{ state: 'closed', merged_at: '2026-01-01T00:00:00Z' }],
      'pr-merged',
    ],
    [{ state: 'closed', labels: [], title: 'X' }, [], 'issue-closed'],
  ])(
    'sweepStale reaps a finished claim (%#) and emits lane_file_claim_reaped naming #1',
    async (issue, prs, reason) => {
      const { guard, events, log } = await seed(1);
      const reaped = await guard.sweepStale({
        isStale: createGithubLaneClaimStalenessProbe({ octokit: guardOctokit(issue, prs), branchPrefix: 'factory' }),
        log,
      });
      expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
      expect(reaped).toHaveLength(1);
      expect(reaped[0]).toMatchObject({ claim: { issue: '1' }, reason });
      expect(events).toHaveLength(1);
      expect(events[0][0]).toBe('lane_file_claim_reaped');
      expect(events[0][1]).toContain('#1');
      expect(events[0][1]).toContain(reason);
    },
  );

  it('sweepStale keeps the live #3 claim while reaping the finished #1 claim', async () => {
    const { guard, events, log } = await seed(1, 3);
    const reaped = await guard.sweepStale({
      isStale: async (claim) => (claim.issue === '1' ? 'issue-closed' : undefined),
      log,
    });
    expect(reaped.map((r) => r.claim.issue)).toEqual(['1']);
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(await guard.claimsForIssue(workKeyFromIssue(3))).toHaveLength(1);
    expect(events.some(([, msg]) => msg.includes('#3'))).toBe(false);
  });

  it('keeps the claim when the probe throws', async () => {
    const { file, guard, events, log } = await seed(1);
    const before = await readFile(file, 'utf-8');
    const reaped = await guard.sweepStale({
      isStale: async () => {
        throw new Error('boom');
      },
      log,
    });
    expect(reaped).toEqual([]);
    expect(events).toEqual([]);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('returns [] without rewriting the file when nothing is stale', async () => {
    const { file, guard } = await seed(1);
    const before = await readFile(file, 'utf-8');
    await expect(guard.sweepStale({ isStale: async () => undefined })).resolves.toEqual([]);
    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('does not create the file when there are no claims', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await expect(guard.sweepStale({ isStale: async () => 'issue-closed' })).resolves.toEqual([]);
    await expect(readFile(file, 'utf-8')).rejects.toThrow();
  });

  it('scopes to opts.repo: other repos are neither probed nor removed', async () => {
    const { guard } = await seed(1);
    await guard.register('other/repo', workKeyFromIssue(5), ['z.swift']);
    const probe = recordArgs(async (_: LaneFileClaim) => 'issue-closed' as const);
    await guard.sweepStale({ isStale: probe.fn, repo: 'acme/repo' });
    expect(probe.calls.map(([c]) => c.repo)).toEqual(['acme/repo']);
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(await guard.claimsForIssue(workKeyFromIssue(5))).toHaveLength(1);
  });

  it('keeps a claim that was re-registered after it was probed', async () => {
    const { guard, events, log } = await seed(1);
    const reaped = await guard.sweepStale({
      isStale: async () => {
        await new Promise((r) => setTimeout(r, 5));
        await guard.register('acme/repo', workKeyFromIssue(1), ['f1.swift']);
        return 'issue-closed';
      },
      log,
    });
    expect(reaped).toEqual([]);
    expect(events).toEqual([]);
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toHaveLength(1);
  });
});

describe('releaseLaneClaim', () => {
  it('releaseLaneClaim removes the #1 claim and resolves true without logging', async () => {
    const guard = new LaneFileGuard(await tmpFile());
    await guard.register('o/r', workKeyFromIssue(1), ['src/a.ts']);
    const events: Array<[string, string]> = [];
    const ok = await releaseLaneClaim(guard, 'o/r', workKeyFromIssue(1), (type, msg) => events.push([type, msg]));
    expect(ok).toBe(true);
    expect(await guard.claimsForIssue(workKeyFromIssue(1))).toEqual([]);
    expect(events).toEqual([]);
  });

  it('releaseLaneClaim logs lane_file_release_failed naming #1, resolves false and keeps the claim when the write fails', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    await guard.register('o/r', workKeyFromIssue(1), ['src/a.ts']);
    await mkdir(`${file}.tmp`);
    const events: Array<[string, string]> = [];
    const ok = await releaseLaneClaim(guard, 'o/r', workKeyFromIssue(1), (type, msg) => events.push([type, msg]));
    expect(ok).toBe(false);
    const failed = events.filter(([type]) => type === 'lane_file_release_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0][1]).toContain('#1');
    expect(await readFile(file, 'utf8')).toContain('o/r#1');
  });

  it('releaseLaneClaim on an unclaimed issue is a silent no-op', async () => {
    const file = await tmpFile();
    const guard = new LaneFileGuard(file);
    const events: Array<[string, string]> = [];
    const ok = await releaseLaneClaim(guard, 'o/r', workKeyFromIssue(7), (type, msg) => events.push([type, msg]));
    expect(ok).toBe(true);
    expect(events).toEqual([]);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });
});
