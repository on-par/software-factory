import type { Octokit } from '@octokit/rest';
import { beforeEach, describe, expect, it } from 'vitest';

import type { shipPhase as realShipPhase } from '../phases/ship.js';
import { DEFAULT_REVIEW_FLOOR_RULES } from '../review/floor.js';
import { t1SampleValue } from '../review/routing.js';
import { recordArgs } from '../test-support/recorders.js';
import { phaseMocks, runPolicy, runRequest, stubPorts, WORK } from './run-issue-test-helpers.js';
import { runIssue, type RunRequest } from './run-issue.js';

const { phases, reset } = phaseMocks();
const policy = runPolicy();

const RATE = 0.25;
function firstIssueNumberWhere(pick: (value: number) => boolean): number {
  for (let n = 1; n < 1000; n++) if (pick(t1SampleValue('o/r', n))) return n;
  throw new Error('no issue number found');
}
const SAMPLED = firstIssueNumberWhere((v) => v < RATE);
const UNSAMPLED = firstIssueNumberWhere((v) => v >= RATE);

function request(issue: number, prClassifier: NonNullable<RunRequest['prClassifier']>): RunRequest {
  const work = { ...WORK, id: `github-issue:o/r#${issue}` };
  return runRequest({ issue, branch: `issue-${issue}-fix-the-thing`, work, prClassifier });
}

const classifier = {
  rules: DEFAULT_REVIEW_FLOOR_RULES,
  gateLabel: 'no-auto-merge',
  trustTier: 'T0' as const,
  t1SampleRate: 0.25,
};
const t1 = { ...classifier, trustTier: 'T1' as const, t1SampleRate: RATE };
const t2 = { ...classifier, trustTier: 'T2' as const, t1SampleRate: RATE };

function setup(path: string, labelError?: Error, readError?: Error) {
  const addLabels = recordArgs(async (_a: { owner: string; repo: string; issue_number: number; labels: string[] }) => {
    if (labelError) throw labelError;
    return {};
  });
  const shipped: Parameters<typeof realShipPhase>[0][] = [];
  const octokit = Object.assign({} as Octokit, { rest: { issues: { addLabels: addLabels.fn } } });
  const events: { kind: string; msg: string }[] = [];
  const ports = stubPorts({
    ...phases,
    octokit,
    events: () => (kind: string, msg: string) => void events.push({ kind, msg }),
    shipPhase: (o) => (shipped.push(o), phases.shipPhase(o)),
    readReviewFloorChanges: async () => {
      if (readError) throw readError;
      return [{ path, added: 1, removed: 0 }];
    },
  });
  const gated = () => events.filter((e) => e.kind === 'merge-gated');
  return { labels: addLabels.calls, shipped, ports, gated, events };
}

beforeEach(reset);

describe('T1 sampling (#1958)', () => {
  it('holds a sampled A-floor PR: labels no-auto-merge and logs t1-sampled', async () => {
    const t = setup('docs/guide.md');
    const outcome = await runIssue(request(SAMPLED, t1), policy, t.ports);
    expect(outcome.state).toBe('ready');
    expect(t.labels).toEqual([
      [
        {
          owner: 'o',
          repo: 'r',
          issue_number: SAMPLED,
          labels: ['no-auto-merge'],
        },
      ],
    ]);
    expect(t.gated()).toHaveLength(1);
    expect(t.gated()[0].msg.startsWith('t1-sampled')).toBe(true);
    expect(t.shipped[0]!.reviewRouting?.sample?.held).toBe(true);
  });

  it('lets an unsampled A-floor PR through with no label', async () => {
    const t = setup('docs/guide.md');
    await runIssue(request(UNSAMPLED, t1), policy, t.ports);
    expect(t.labels).toEqual([]);
    expect(t.gated()).toHaveLength(0);
    expect(t.shipped[0]!.reviewRouting).toMatchObject({ gated: false, sample: { held: false } });
  });

  it('holds a sensitive-path PR even when the sample would not', async () => {
    const t = setup('.github/workflows/ci.yml');
    await runIssue(request(UNSAMPLED, t1), policy, t.ports);
    expect(t.labels).toHaveLength(1);
    expect(t.labels[0]![0].labels).toEqual(['no-auto-merge']);
    expect(t.gated()[0].msg).toContain('classifier:floor:C:');
  });

  it('does not sample at T0, even at rate 1', async () => {
    const t = setup('docs/guide.md');
    await runIssue(request(SAMPLED, { ...classifier, t1SampleRate: 1 }), policy, t.ports);
    expect(t.labels).toEqual([]);
    expect(t.shipped[0]!.reviewRouting?.sample).toBeUndefined();
  });

  it('parks held and never ships when the label for a sampled PR cannot be applied', async () => {
    const t = setup('docs/guide.md', new Error('403'));
    const outcome = await runIssue(request(SAMPLED, t1), policy, t.ports);
    expect(outcome).toMatchObject({ state: 'parked', reason: 'held' });
    expect(t.shipped).toEqual([]);
    expect(outcome).not.toHaveProperty('prNumber');
  });
});

describe('T2 auto-merge receipt (#1960)', () => {
  it('records a t2-auto receipt and applies no label for an eligible docs-only PR at T2', async () => {
    const t = setup('docs/guide.md');
    await runIssue(request(UNSAMPLED, t2), policy, t.ports);
    expect(t.labels).toEqual([]);
    const land = t.events.filter((e) => e.kind === 'land');
    expect(land).toHaveLength(1);
    expect(land[0].msg.startsWith('t2-auto')).toBe(true);
    expect(t.gated()).toHaveLength(0);
    expect(t.shipped[0]!.reviewRouting).toMatchObject({
      gated: false,
      receipt: 't2-auto',
      trustTier: { configured: 'T2', effective: 'T2' },
    });
  });

  it('holds a class C PR at T2 with no-auto-merge and no receipt', async () => {
    const t = setup('.github/workflows/ci.yml');
    await runIssue(request(UNSAMPLED, t2), policy, t.ports);
    expect(t.labels).toEqual([
      [
        {
          owner: 'o',
          repo: 'r',
          issue_number: UNSAMPLED,
          labels: ['no-auto-merge'],
        },
      ],
    ]);
    expect(t.gated()[0].msg).toContain('classifier:floor:C:');
    const routing = t.shipped[0]!.reviewRouting;
    expect(routing?.trustTier?.effective).toBe('T2');
    expect(routing?.receipt).toBeUndefined();
  });

  it('holds a classifier-error PR at T2 with no-auto-merge and no receipt', async () => {
    const t = setup('docs/guide.md', undefined, new Error('diff failed'));
    await runIssue(request(UNSAMPLED, t2), policy, t.ports);
    expect(t.labels).toHaveLength(1);
    expect(t.labels[0]![0].labels).toEqual(['no-auto-merge']);
    expect(t.gated()[0].msg).toContain('classifier:error');
    expect(t.shipped[0]!.reviewRouting?.receipt).toBeUndefined();
  });

  it('a demoted T2 samples like T1: a sampled PR gets no-auto-merge and no receipt', async () => {
    const t = setup('docs/guide.md');
    await runIssue(request(SAMPLED, { ...t2, demotion: { reason: 'slip on #99' } }), policy, t.ports);
    expect(t.labels).toHaveLength(1);
    expect(t.labels[0]![0].labels).toEqual(['no-auto-merge']);
    expect(t.gated()[0].msg.startsWith('t1-sampled')).toBe(true);
    expect(t.events.some((e) => e.kind === 'warn' && e.msg.includes('demoted to T1'))).toBe(true);
    expect(t.shipped[0]!.reviewRouting?.receipt).toBeUndefined();
  });

  it('a demoted T2 lets an unsampled PR through with no receipt', async () => {
    const t = setup('docs/guide.md');
    await runIssue(request(UNSAMPLED, { ...t2, demotion: { reason: 'slip on #99' } }), policy, t.ports);
    expect(t.labels).toEqual([]);
    const routing = t.shipped[0]!.reviewRouting;
    expect(routing?.sample?.held).toBe(false);
    expect(routing?.receipt).toBeUndefined();
  });
});
