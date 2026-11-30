import { describe, expect, it, vi } from 'vitest';

import type { VisualProofResult } from '../checkers/visual-proof.js';
import { recorder } from '../test-support/recording-fakes.test.js';
import { finishShip } from './ship-finish.js';
import type { ShipPhaseOptions } from './ship-options.js';

const HEAD = 'a'.repeat(40);

function setup(gate?: ShipPhaseOptions['visualProofGate'], extra: Partial<ShipPhaseOptions> = {}) {
  const graphql = recorder(async () => ({}));
  const log = recorder<[string, string]>();
  const octokit: any = {
    graphql,
    rest: { pulls: { get: vi.fn(async () => ({ data: { draft: true, node_id: 'PR_1' } })) } },
  };
  const opts = {
    octokit,
    worktree: '/tmp/wt',
    log,
    ...(gate ? { visualProofGate: gate } : {}),
    ...extra,
  } as ShipPhaseOptions;
  const run: any = vi.fn(async () => ({ stdout: `${HEAD}\n` }));
  const finish = (ctx: Partial<Parameters<typeof finishShip>[0]> = {}) =>
    finishShip({ opts, run, owner: 'o', repoName: 'r', prNumber: 5, headSha: HEAD, ...ctx });
  return { finish, mutations: graphql.calls, logged: log.calls };
}

const recordingGate = (patch: Partial<VisualProofResult>) => recorder(async (_input: unknown) => proof(patch));

const proof = (patch: Partial<VisualProofResult>): VisualProofResult => ({
  status: 'pass',
  headSha: HEAD,
  runId: 'run',
  captures: [],
  ...patch,
});

describe('finishShip visual proof gate (#2232)', () => {
  it('does not mark the PR ready when visual proof fails and names the diagnostic', async () => {
    const { finish, mutations } = setup(async () => proof({ status: 'fail', diagnostic: 'blank or empty image' }));
    const r = await finish();
    expect(r).toMatchObject({ ok: false, prNumber: 5, headSha: HEAD, visualProof: { status: 'fail' } });
    expect(r.reason).toContain('blank or empty image');
    expect(mutations).toEqual([]);
  });

  it.each([
    ['proof is not required', { status: 'not-required' as const }, { status: 'not-required' }],
    ['proof passes', {}, { status: 'pass', headSha: HEAD }],
  ])('leaves a ci-pending draft when CI is pending and %s (#4047)', async (_label, patch, visualProof) => {
    const gate = recordingGate(patch);
    const { finish, mutations } = setup(gate);
    const r = await finish({ ciOutcome: 'timeout' });
    expect(gate.calls).toEqual([[{ prNumber: 5, headSha: HEAD }]]);
    expect(r).toMatchObject({
      ok: true,
      draft: true,
      ciPending: true,
      draftReason: 'ci-pending',
      ciOutcome: 'timeout',
      visualProof,
    });
    expect(mutations).toEqual([]);
  });

  it('fails SHIP with unavailable proof when the gate throws while CI is pending (#4047)', async () => {
    const r = await setup(async () => {
      throw new Error('start exited');
    }).finish({ ciOutcome: 'timeout' });
    expect(r).toMatchObject({
      ok: false,
      draft: true,
      ciPending: true,
      visualProof: { status: 'unavailable', diagnostic: 'start exited' },
    });
    expect(r.reason).toContain('start exited');
  });

  it('includes visualProof in the ok result on pass, marks ready, and logs uncovered UI files', async () => {
    const { finish, mutations, logged } = setup(async () => proof({ uncovered: ['web/a.css', 'web/b.css'] }));
    expect(await finish()).toMatchObject({ ok: true, visualProof: { status: 'pass' } });
    expect(mutations).toHaveLength(1);
    expect(logged).toContainEqual([
      'warn',
      'visual proof coverage: UI files not covered by any visualProof route: web/a.css, web/b.css',
    ]);
  });

  it('resolves the head from git when none was supplied', async () => {
    const gate = recordingGate({ status: 'not-required' });
    const r = await setup(gate).finish({ headSha: undefined });
    expect(r).toMatchObject({ ok: true, visualProof: { status: 'not-required' } });
    expect(gate.calls).toEqual([[{ prNumber: 5, headSha: HEAD }]]);
  });

  it('advisory mode: a non-pass result warns, marks ready and carries visualProof (#4047)', async () => {
    const gate = async () => proof({ status: 'fail', diagnostic: 'blank or empty image' });
    const { finish, mutations, logged } = setup(gate, { visualProofMode: 'advisory' });
    const r = await finish();
    expect(r).toMatchObject({
      ok: true,
      prNumber: 5,
      visualProof: { status: 'fail', diagnostic: 'blank or empty image' },
    });
    expect(r).not.toHaveProperty('draft');
    expect(mutations).toHaveLength(1);
    expect(logged).toContainEqual([
      'warn',
      `visual proof fail for PR #5 at ${HEAD.slice(0, 12)}: blank or empty image (advisory: not blocking SHIP)`,
    ]);
  });

  it('advisory mode: unavailable proof while CI is pending leaves a ci-pending draft (#4047)', async () => {
    const { finish, mutations } = setup(
      async () => {
        throw new Error('no port');
      },
      { visualProofMode: 'advisory' },
    );
    const r = await finish({ ciOutcome: 'timeout' });
    expect(r).toMatchObject({
      ok: true,
      draft: true,
      draftReason: 'ci-pending',
      visualProof: { status: 'unavailable', diagnostic: 'no port' },
    });
    expect(mutations).toEqual([]);
  });

  it('required mode (explicit): a non-pass result still fails SHIP (#4047)', async () => {
    const { finish, mutations } = setup(async () => proof({ status: 'unavailable', diagnostic: 'x' }), {
      visualProofMode: 'required',
    });
    expect(await finish()).toMatchObject({ ok: false, visualProof: { status: 'unavailable' } });
    expect(mutations).toEqual([]);
  });

  it('behaves as before with no gate', async () => {
    const { finish, mutations } = setup();
    const r = await finish();
    expect(r).toEqual({ ok: true, prNumber: 5, headSha: HEAD });
    expect(mutations).toHaveLength(1);
  });
});
