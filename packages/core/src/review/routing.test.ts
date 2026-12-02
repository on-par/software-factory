import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { DiffRunner } from '../checkers/design-smells.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { DEFAULT_REVIEW_FLOOR_RULES } from './floor.js';
import {
  classifierGateReason,
  decideT1Sample,
  decideTrustTier,
  effectiveTrustTier,
  parseNumstat,
  readReviewFloorChanges,
  resolveReviewRouting,
  t1SampleValue,
  type ReviewRouting,
} from './routing.js';

const rules = DEFAULT_REVIEW_FLOOR_RULES;
const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

describe('parseNumstat', () => {
  it('parses added/removed/path and skips blank lines', () => {
    expect(parseNumstat('3\t1\tsrc/a.ts\n\n10\t0\tdocs/b.md\n')).toEqual([
      { path: 'src/a.ts', added: 3, removed: 1 },
      { path: 'docs/b.md', added: 10, removed: 0 },
    ]);
  });

  it('turns a binary file’s "-" counts into NaN', () => {
    const [change] = parseNumstat('-\t-\timg.png\n');
    expect(change.path).toBe('img.png');
    expect(Number.isNaN(change.added)).toBe(true);
    expect(Number.isNaN(change.removed)).toBe(true);
  });
});

describe('classifierGateReason', () => {
  it('joins the floor class and fired rule ids', () => {
    expect(
      classifierGateReason({
        floor: 'C',
        rules: [
          { id: 'workflows', class: 'C', paths: ['.github/workflows/ci.yml'] },
          { id: 'x', class: 'B', paths: [] },
        ],
      }),
    ).toBe('classifier:floor:C:workflows,x');
  });
});

describe('resolveReviewRouting', () => {
  const route = (changes: { path: string; added: number; removed: number }[]) =>
    resolveReviewRouting({ worktree: '/w', rules, readChanges: async () => changes });

  it.each([
    ['docs/guide.md', 'A', false, undefined],
    ['.github/workflows/ci.yml', 'C', true, /^classifier:floor:C:workflows/],
    ['src/x.ts', 'B', true, /^classifier:floor:B/],
  ] as const)('%s ⇒ floor %s, gated %s', async (path, floor, gated, reason) => {
    const r = await route([{ path, added: 1, removed: 0 }]);
    expect(r).toMatchObject({ floor, gated });
    if (reason) expect(r.reason).toMatch(reason);
    else expect(r.reason).toBeUndefined();
  });

  it('a throwing reader fails closed', async () => {
    const r = await resolveReviewRouting({
      worktree: '/w',
      rules,
      readChanges: async () => {
        throw new Error('boom');
      },
    });
    expect(r).toEqual({ floor: null, rules: [], gated: true, reason: 'classifier:error', error: 'boom' });
  });

  it('passes parentBaseRef to readChanges (#2716)', async () => {
    const seen: (string | undefined)[] = [];
    await resolveReviewRouting({
      worktree: '/w',
      fallbackBaseRef: 'deadbeef',
      parentBaseRef: 'slice-1',
      rules,
      readChanges: async (_w, _f, p) => {
        seen.push(p);
        return [];
      },
    });
    expect(seen).toEqual(['slice-1']);
  });
});

describe('readReviewFloorChanges', () => {
  function fakeRun(handlers: Record<string, { ok: boolean; stdout?: string }>): {
    run: DiffRunner;
    calls: string[];
  } {
    const calls: string[] = [];
    const run: DiffRunner = async (argv) => {
      const key = argv.join(' ');
      calls.push(key);
      const hit = Object.entries(handlers).find(([k]) => key.startsWith(k));
      const res = hit?.[1] ?? { ok: false };
      return { ok: res.ok, stdout: res.stdout ?? '' };
    };
    return { run, calls };
  }

  it('diffs against the merge-base of origin/main and includes untracked files', async () => {
    const { run, calls } = fakeRun({
      'git rev-parse --verify --quiet origin/main': { ok: true },
      'git merge-base origin/main HEAD': { ok: true, stdout: 'abc123\n' },
      'git diff --numstat --no-renames abc123': { ok: true, stdout: '1\t2\tsrc/a.ts\n' },
      'git ls-files --others': { ok: true, stdout: 'new.txt\nempty.txt\n' },
    });
    const files: Record<string, string> = { '/w/new.txt': 'a\nb\n', '/w/empty.txt': '' };
    const changes = await readReviewFloorChanges('/w', { run, readFile: (p) => files[p] });
    expect(changes).toEqual([
      { path: 'src/a.ts', added: 1, removed: 2 },
      { path: 'new.txt', added: 2, removed: 0 },
      { path: 'empty.txt', added: 0, removed: 0 },
    ]);
    expect(calls).toContain('git diff --numstat --no-renames abc123');
  });

  it('throws when parentBaseRef does not resolve, without falling back (#2716)', async () => {
    const { run, calls } = fakeRun({
      'git rev-parse --verify --quiet origin/main': { ok: true },
    });
    await expect(readReviewFloorChanges('/w', { run, parentBaseRef: 'slice-1' })).rejects.toThrow(/does not resolve/);
    expect(calls.some((c) => c.includes('origin/main'))).toBe(false);
  });

  it('falls back to fallbackBaseRef', async () => {
    const { run, calls } = fakeRun({
      'git rev-parse --verify --quiet deadbeef': { ok: true },
      'git diff --numstat --no-renames deadbeef': { ok: true },
      'git ls-files --others': { ok: true },
    });
    await readReviewFloorChanges('/w', { run, fallbackBaseRef: 'deadbeef' });
    expect(calls).toContain('git diff --numstat --no-renames deadbeef');
  });

  it('throws when no base ref resolves', async () => {
    const { run } = fakeRun({});
    await expect(readReviewFloorChanges('/w', { run })).rejects.toThrow(/no base ref/);
  });

  it.each([
    { parent: true, ok: true, output: '  abc123\n', expected: 'abc123' },
    { parent: true, ok: true, output: '  \n', expected: 'slice-1' },
    { parent: true, ok: false, output: 'ignored', expected: 'slice-1' },
    { parent: false, ok: true, output: '  abc123\n', expected: 'abc123' },
    { parent: false, ok: true, output: '  \n', expected: 'origin/main' },
    { parent: false, ok: false, output: 'ignored', expected: 'origin/main' },
  ])('chooses base $expected for parent=$parent, ok=$ok', async ({ parent, ok, output, expected }) => {
    const ref = parent ? 'slice-1' : 'origin/main';
    const { run, calls } = fakeRun({
      [`git rev-parse --verify --quiet ${ref}`]: { ok: true },
      [`git merge-base ${ref} HEAD`]: { ok, stdout: output },
      [`git diff --numstat --no-renames ${expected}`]: { ok: true, stdout: '1\t0\tdocs/a.md\n' },
      'git ls-files --others --exclude-standard': { ok: true },
    });
    expect(
      await readReviewFloorChanges('/w', {
        run,
        fallbackBaseRef: 'fallback',
        ...(parent ? { parentBaseRef: ref } : {}),
      }),
    ).toEqual([{ path: 'docs/a.md', added: 1, removed: 0 }]);
    expect(calls.filter((call) => call.includes('fallback') || (parent && call.includes('origin/main')))).toEqual([]);
  });

  it('rejects an unresolved fallback ref', async () => {
    const { run, calls } = fakeRun({});
    await expect(readReviewFloorChanges('/w', { run, fallbackBaseRef: 'missing' })).rejects.toThrow(
      'no base ref for review floor (tried origin/main, origin/master, build diff base)',
    );
    expect(calls.filter((call) => call.includes('missing'))).toEqual([
      'git rev-parse --verify --quiet missing^{commit}',
    ]);
  });

  it('reads untracked files by default and skips blank listing lines', async () => {
    const dir = await tempDirs.make('review-floor-');
    writeFileSync(join(dir, 'trailing.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'plain.txt'), 'one\ntwo');
    const { run } = fakeRun({
      'git rev-parse --verify --quiet origin/main': { ok: true },
      'git diff --numstat --no-renames origin/main': { ok: true },
      'git ls-files --others --exclude-standard': { ok: true, stdout: '\ntrailing.txt\n  \nplain.txt\n' },
    });
    expect(await readReviewFloorChanges(dir, { run })).toEqual([
      { path: 'trailing.txt', added: 2, removed: 0 },
      { path: 'plain.txt', added: 2, removed: 0 },
    ]);
  });

  it('throws when numstat fails', async () => {
    const { run } = fakeRun({ 'git rev-parse --verify --quiet origin/main': { ok: true } });
    await expect(readReviewFloorChanges('/w', { run })).rejects.toThrow(/numstat/);
  });

  it('throws when listing untracked files fails', async () => {
    const { run } = fakeRun({
      'git rev-parse --verify --quiet origin/main': { ok: true },
      'git diff --numstat': { ok: true },
    });
    await expect(readReviewFloorChanges('/w', { run })).rejects.toThrow(/ls-files/);
  });
});

describe('t1SampleValue (#1958)', () => {
  it('is deterministic and in [0,1)', () => {
    for (const [repo, issue] of [
      ['o/r', 1],
      ['o/r', 1958],
      ['On-Par/Software_Factory', 99999],
    ] as const) {
      const v = t1SampleValue(repo, issue);
      expect(t1SampleValue(repo, issue)).toBe(v);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('varies with the issue and the repo', () => {
    expect(t1SampleValue('o/r', 1)).not.toBe(t1SampleValue('o/r', 2));
    expect(t1SampleValue('o/r', 1)).not.toBe(t1SampleValue('o/q', 1));
  });
});

describe('decideT1Sample (#1958)', () => {
  const aFloor: ReviewRouting = { floor: 'A', rules: [], gated: false };
  const input = { repo: 'o/r', issue: 7 };
  const value = t1SampleValue('o/r', 7);

  it('holds a sample below the rate at T1', () => {
    const out = decideT1Sample(aFloor, { trustTier: 'T1', t1SampleRate: value + 0.01 }, input);
    expect(out).toMatchObject({
      gated: true,
      reason: expect.stringContaining('t1-sampled'),
      sample: { value, held: true },
    });
  });

  it('does not hold a sample at or above the rate, but records it', () => {
    const out = decideT1Sample(aFloor, { trustTier: 'T1', t1SampleRate: value }, input);
    expect(out.gated).toBe(false);
    expect(out.reason).toBeUndefined();
    expect(out.sample).toEqual({ value, rate: value, held: false });
  });

  it('never samples at rate 0', () => {
    expect(decideT1Sample(aFloor, { trustTier: 'T1', t1SampleRate: 0 }, input).gated).toBe(false);
  });

  it('returns the routing untouched at T0 and T2 even when the sample is below the rate', () => {
    for (const trustTier of ['T0', 'T2'] as const) {
      expect(decideT1Sample(aFloor, { trustTier, t1SampleRate: 1 }, input)).toBe(aFloor);
    }
  });

  it.each<[string, ReviewRouting]>([
    ['a classifier:error routing', { floor: null, rules: [], gated: true, reason: 'classifier:error', error: 'x' }],
    ['a C floor', { floor: 'C', rules: [], gated: true, reason: 'classifier:floor:C:workflows' }],
    ['an ungated B floor', { floor: 'B', rules: [], gated: false }],
    ['an already gated A floor', { floor: 'A', rules: [], gated: true, reason: 'held' }],
  ])('returns %s untouched at T1', (_n, routing) => {
    expect(decideT1Sample(routing, { trustTier: 'T1', t1SampleRate: 1 }, input)).toBe(routing);
  });
});

describe('effectiveTrustTier (#1960)', () => {
  const demotion = { reason: 'slip on #99' };

  it('drops a demoted tier one rung and floors at T0', () => {
    expect(effectiveTrustTier('T2', demotion)).toBe('T1');
    expect(effectiveTrustTier('T1', demotion)).toBe('T0');
    expect(effectiveTrustTier('T0', demotion)).toBe('T0');
  });

  it('is the identity without a demotion', () => {
    for (const tier of ['T0', 'T1', 'T2'] as const) expect(effectiveTrustTier(tier)).toBe(tier);
  });

  it('fails closed to T0 for an unknown tier', () => {
    expect(effectiveTrustTier('T9' as never)).toBe('T0');
  });
});

describe('decideTrustTier (#1960)', () => {
  const aFloor: ReviewRouting = { floor: 'A', rules: [], gated: false };
  const input = { repo: 'o/r', issue: 7 };
  const value = t1SampleValue('o/r', 7);
  const demotion = { reason: 'slip on #99' };

  it('records a t2-auto receipt for an ungated A floor at T2', () => {
    const out = decideTrustTier(aFloor, { trustTier: 'T2', t1SampleRate: 1 }, input);
    expect(out).toMatchObject({
      gated: false,
      receipt: 't2-auto',
      trustTier: { configured: 'T2', effective: 'T2' },
    });
    expect(out.sample).toBeUndefined();
  });

  it('samples a demoted T2 like T1: held sample, no receipt', () => {
    const out = decideTrustTier(aFloor, { trustTier: 'T2', t1SampleRate: value + 0.01, demotion }, input);
    expect(out).toMatchObject({
      gated: true,
      reason: expect.stringContaining('t1-sampled'),
      trustTier: { configured: 'T2', effective: 'T1', demotion: 'slip on #99' },
    });
    expect(out.receipt).toBeUndefined();
  });

  it('records an unheld sample and no receipt for a demoted T2 at rate 0', () => {
    const out = decideTrustTier(aFloor, { trustTier: 'T2', t1SampleRate: 0, demotion }, input);
    expect(out.gated).toBe(false);
    expect(out.sample).toMatchObject({ held: false });
    expect(out.receipt).toBeUndefined();
  });

  it('returns the routing untouched at T0 without a demotion', () => {
    expect(decideTrustTier(aFloor, { trustTier: 'T0', t1SampleRate: 1 }, input)).toStrictEqual(aFloor);
  });
});

describe('trust routing edge cases', () => {
  const input = { repo: 'o/r', issue: 7 };

  it('only issues a receipt for an ungated A floor at T2', () => {
    const a: ReviewRouting = { floor: 'A', rules: [], gated: false };
    const b: ReviewRouting = { floor: 'B', rules: [], gated: false };
    const gatedA: ReviewRouting = { floor: 'A', rules: [], gated: true, reason: 'held' };
    const errored: ReviewRouting = { floor: null, rules: [], gated: true, reason: 'classifier:error', error: 'boom' };
    expect(decideTrustTier(errored, { trustTier: 'T2', t1SampleRate: 0 }, input)).toEqual({
      ...errored,
      trustTier: { configured: 'T2', effective: 'T2' },
    });
    expect(decideTrustTier(a, { trustTier: 'T2', t1SampleRate: 0 }, input)).toEqual({
      ...a,
      trustTier: { configured: 'T2', effective: 'T2' },
      receipt: 't2-auto',
    });
    expect(decideTrustTier(b, { trustTier: 'T2', t1SampleRate: 0 }, input)).toEqual({
      ...b,
      trustTier: { configured: 'T2', effective: 'T2' },
    });
    expect(decideTrustTier(gatedA, { trustTier: 'T2', t1SampleRate: 0 }, input)).toEqual({
      ...gatedA,
      trustTier: { configured: 'T2', effective: 'T2' },
    });
    expect(decideTrustTier(a, { trustTier: 'T0', t1SampleRate: 0 }, input)).toEqual(a);
    expect(decideTrustTier(a, { trustTier: 'T9' as never, t1SampleRate: 0 }, input)).toEqual({
      ...a,
      trustTier: { configured: 'T9', effective: 'T0' },
    });
  });
});
