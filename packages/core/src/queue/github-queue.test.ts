import { describe, expect, it } from 'vitest';

import {
  CLAIMED_BY_LABEL_PREFIX,
  claimedByLabel,
  claimExpiresLabel,
  CLAIM_EXPIRES_LABEL_PREFIX,
  createGithubQueue,
  createOctokitQueueClient,
  defaultClaimantId,
  DEFAULT_CLAIM_LEASE_MS,
  IN_PROGRESS_LABEL,
  LANE_LABEL_PREFIX,
  laneLabel,
  MAX_LABEL_NAME_LENGTH,
  parseClaimExpiresLabel,
  PARKED_LABEL,
  planQueueMigration,
  QUEUED_LABEL,
  QUEUE_ORDER_LABEL_PREFIX,
  queueOrderLabel,
  queueLabelSpecs,
  type QueueGitHubClient,
} from './github-queue.js';
import { createFakeStore } from '../test-support/fake-queue-store.js';

type QueueOptions = Parameters<typeof createGithubQueue>[0];
const queueFor = (client: QueueGitHubClient, extra: Partial<QueueOptions> = {}) =>
  createGithubQueue({ client, owner: 'o', repo: 'r', claimantId: 'aaa-1', ...extra });
const queued = (lane: string, order: number) => [QUEUED_LABEL, laneLabel(lane), queueOrderLabel(order)];
const labelsOf = (state: Map<number, Set<string>>, issue: number) => [...(state.get(issue) ?? [])];
const frozen = (state: Map<number, Set<string>>) => JSON.stringify([...state].map(([n, l]) => [n, [...l]]));
const hasPrefix = (labels: string[], prefix: string) => labels.some((l) => l.startsWith(prefix));
const titled = (client: QueueGitHubClient): QueueGitHubClient => ({
  ...client,
  listOpenIssuesWithLabels: async () => [{ number: 7, labels: [QUEUED_LABEL], title: 'Hello' }],
});
const opts = { owner: 'o', repo: 'r' };

describe('label taxonomy', () => {
  it('exposes the taxonomy constants', () => {
    expect([
      QUEUED_LABEL,
      IN_PROGRESS_LABEL,
      PARKED_LABEL,
      LANE_LABEL_PREFIX,
      QUEUE_ORDER_LABEL_PREFIX,
      CLAIMED_BY_LABEL_PREFIX,
      CLAIM_EXPIRES_LABEL_PREFIX,
    ]).toEqual([
      'factory:queued',
      'factory:in-progress',
      'factory:parked',
      'factory:lane:',
      'factory:order:',
      'factory:claimed-by:',
      'factory:claim-expires:',
    ]);
    expect(DEFAULT_CLAIM_LEASE_MS).toBe(15 * 60 * 1000);
  });

  it('builds, slugifies, and truncates lane, order, and claimant labels', () => {
    expect(laneLabel('build')).toBe('factory:lane:build');
    expect(laneLabel('Feature/Big Lane')).toBe('factory:lane:feature-big-lane');
    expect(laneLabel('x'.repeat(200)).length).toBeLessThanOrEqual(MAX_LABEL_NAME_LENGTH);
    expect(claimedByLabel('y'.repeat(200)).length).toBeLessThanOrEqual(MAX_LABEL_NAME_LENGTH);
    expect(queueOrderLabel(42)).toBe('factory:order:42');
    expect(laneLabel('!!!')).toBe('factory:lane:unknown');
    expect(claimedByLabel('!!!')).toBe('factory:claimed-by:unknown');
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('queueOrderLabel rejects an invalid position: %s', (position) => {
    expect(() => queueOrderLabel(position)).toThrow(RangeError);
  });

  it('round-trips an epoch-second expiry and rejects malformed expiry labels', () => {
    expect(claimExpiresLabel(1_700_000_000)).toBe('factory:claim-expires:1700000000');
    expect(parseClaimExpiresLabel('factory:claim-expires:1700000000')).toBe(1_700_000_000);
    expect(parseClaimExpiresLabel(QUEUED_LABEL)).toBeNull();
    expect(parseClaimExpiresLabel('factory:claim-expires:not-a-number')).toBeNull();
    expect(parseClaimExpiresLabel('factory:claim-expires:')).toBeNull();
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('claimExpiresLabel rejects an invalid expiry: %s', (value) => {
    expect(() => claimExpiresLabel(value)).toThrow(RangeError);
  });

  it('defaultClaimantId combines a slugified host with the pid and defaults within the label limit', () => {
    expect(defaultClaimantId('My Host.local', 4242)).toBe('my-host-local-4242');
    const id = defaultClaimantId();
    expect(id.length).toBeGreaterThan(0);
    expect(claimedByLabel(id).length).toBeLessThanOrEqual(MAX_LABEL_NAME_LENGTH);
  });

  it('queueLabelSpecs returns the five taxonomy specs for a lane/claimant, in order', () => {
    expect(queueLabelSpecs('build', 'aaa-1').map((s) => s.name)).toEqual([
      QUEUED_LABEL,
      'factory:lane:build',
      IN_PROGRESS_LABEL,
      'factory:claimed-by:aaa-1',
      PARKED_LABEL,
    ]);
  });
});

describe('list', () => {
  it('returns matching queued issue numbers in explicit lane order, without mutating state', async () => {
    const { client, calls } = createFakeStore([
      { number: 1055, labels: queued('build', 1) },
      { number: 993, labels: queued('build', 2) },
      { number: 3, labels: queued('other', 1) },
    ]);
    expect(await queueFor(client).list('build')).toEqual([1055, 993]);
    expect(calls).toEqual(['listOpenIssuesWithLabels']);
    expect(await queueFor(createFakeStore([]).client).list('build')).toEqual([]);
  });

  it('still rejects a bad order label when no onOrderConflict is given', async () => {
    const { client } = createFakeStore([
      { number: 1, labels: [QUEUED_LABEL, laneLabel('build')] },
      { number: 2, labels: queued('build', 1) },
    ]);
    await expect(queueFor(client).list('build')).rejects.toThrow('invalid GitHub queue state');
  });
});

describe('previewClear', () => {
  it('marks unclaimed queued issues would-clear with their lanes', async () => {
    const { client, calls } = createFakeStore([
      { number: 12, labels: [QUEUED_LABEL, laneLabel('docs')] },
      { number: 10, labels: [QUEUED_LABEL, laneLabel('daw')] },
      { number: 11, labels: [QUEUED_LABEL, laneLabel('daw'), laneLabel('docs')] },
      { number: 13, labels: [laneLabel('daw')] },
      { number: 5, labels: [QUEUED_LABEL, LANE_LABEL_PREFIX] },
    ]);
    expect(await createGithubQueue({ client, ...opts }).previewClear()).toEqual({
      entries: [
        { issue: 5, lanes: [], action: 'would-clear' },
        { issue: 10, lanes: ['daw'], action: 'would-clear' },
        { issue: 11, lanes: ['daw', 'docs'], action: 'would-clear' },
        { issue: 12, lanes: ['docs'], action: 'would-clear' },
      ],
      wouldClear: 4,
      wouldSkip: 0,
    });
    expect(calls).toEqual(['listOpenIssuesWithLabels']);
  });

  it('marks claimed issues would-skip with the claim labels', async () => {
    const { client, calls, state } = createFakeStore([
      { number: 1, labels: [QUEUED_LABEL, laneLabel('daw'), IN_PROGRESS_LABEL, claimedByLabel('host-1')] },
      { number: 2, labels: [QUEUED_LABEL, laneLabel('daw'), claimedByLabel('other')] },
      { number: 3, labels: [QUEUED_LABEL, laneLabel('daw')] },
    ]);
    const before = frozen(state);
    const preview = await createGithubQueue({ client, ...opts }).previewClear();
    expect(preview).toMatchObject({ wouldClear: 1, wouldSkip: 2 });
    expect(preview.entries[0]).toMatchObject({
      issue: 1,
      action: 'would-skip',
      reason: `claimed (${IN_PROGRESS_LABEL}, ${claimedByLabel('host-1')})`,
    });
    expect(preview.entries[1]).toMatchObject({
      issue: 2,
      action: 'would-skip',
      reason: `claimed (${claimedByLabel('other')})`,
    });
    expect(preview.entries[2]).toEqual({ issue: 3, lanes: ['daw'], action: 'would-clear' });
    expect(calls).toEqual(['listOpenIssuesWithLabels']);
    expect(frozen(state)).toBe(before);
  });

  it('copies the issue title when the client provides one', async () => {
    const preview = await createGithubQueue({ client: titled(createFakeStore([]).client), ...opts }).previewClear();
    expect(preview.entries).toEqual([{ issue: 7, lanes: [], title: 'Hello', action: 'would-clear' }]);
  });

  it('limits the preview to one lane when given', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: [QUEUED_LABEL, laneLabel('ops')] },
      { number: 2, labels: [QUEUED_LABEL, laneLabel('review')] },
      { number: 3, labels: [QUEUED_LABEL, laneLabel('ops'), IN_PROGRESS_LABEL, claimedByLabel('host-1')] },
    ]);
    const before = frozen(state);
    const queue = createGithubQueue({ client, ...opts });
    expect(await queue.previewClear('ops')).toEqual({
      entries: [
        { issue: 1, lanes: ['ops'], action: 'would-clear' },
        {
          issue: 3,
          lanes: ['ops'],
          action: 'would-skip',
          reason: `claimed (${IN_PROGRESS_LABEL}, ${claimedByLabel('host-1')})`,
        },
      ],
      wouldClear: 1,
      wouldSkip: 1,
    });
    expect(frozen(state)).toBe(before);
    expect(await queue.previewClear('docs')).toEqual({ entries: [], wouldClear: 0, wouldSkip: 0 });
  });

  it('returns an empty preview for an empty queue', async () => {
    const { client, calls } = createFakeStore([]);
    expect(await createGithubQueue({ client, ...opts }).previewClear()).toEqual({
      entries: [],
      wouldClear: 0,
      wouldSkip: 0,
    });
    expect(calls).toEqual(['listOpenIssuesWithLabels']);
  });
});

describe('clear', () => {
  it('removes queued and order labels but keeps lane labels', async () => {
    const { client, state, calls } = createFakeStore([
      { number: 10, labels: queued('daw', 1) },
      { number: 11, labels: [...queued('docs', 2), queueOrderLabel(5)] },
      { number: 12, labels: [QUEUED_LABEL] },
      { number: 13, labels: [laneLabel('daw')] },
    ]);
    expect(await createGithubQueue({ client, ...opts }).clear()).toEqual({
      entries: [
        { issue: 10, lanes: ['daw'], outcome: 'cleared' },
        { issue: 11, lanes: ['docs'], outcome: 'cleared' },
        { issue: 12, lanes: [], outcome: 'cleared' },
      ],
      cleared: 3,
      skipped: 0,
      failed: 0,
    });
    expect([10, 11, 12, 13].map((n) => labelsOf(state, n))).toEqual([
      [laneLabel('daw')],
      [laneLabel('docs')],
      [],
      [laneLabel('daw')],
    ]);
    expect(calls).not.toContain('addLabels');
    expect(calls).not.toContain('ensureLabel');
  });

  it('skips claimed issues without changing any label', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: [...queued('daw', 1), IN_PROGRESS_LABEL, claimedByLabel('host-1')] },
      { number: 2, labels: [QUEUED_LABEL, claimedByLabel('other')] },
      { number: 3, labels: queued('daw', 2) },
    ]);
    const before1 = labelsOf(state, 1);
    const before2 = labelsOf(state, 2);
    const result = await createGithubQueue({ client, ...opts }).clear();
    expect(result.entries[0]).toMatchObject({
      issue: 1,
      outcome: 'skipped',
      reason: `claimed (${IN_PROGRESS_LABEL}, ${claimedByLabel('host-1')})`,
    });
    expect(result.entries[1]).toMatchObject({
      issue: 2,
      outcome: 'skipped',
      reason: `claimed (${claimedByLabel('other')})`,
    });
    expect(result.entries[2]).toEqual({ issue: 3, lanes: ['daw'], outcome: 'cleared' });
    expect(result).toMatchObject({ cleared: 1, skipped: 2, failed: 0 });
    expect(labelsOf(state, 1)).toEqual(before1);
    expect(labelsOf(state, 2)).toEqual(before2);
    expect(labelsOf(state, 3)).toEqual([laneLabel('daw')]);
  });

  it('re-reads labels per issue and skips an issue claimed since the list call', async () => {
    const { client, calls } = createFakeStore([{ number: 4, labels: [QUEUED_LABEL] }]);
    const racing: QueueGitHubClient = {
      ...client,
      listOpenIssuesWithLabels: async () => [{ number: 4, labels: [QUEUED_LABEL] }],
      getIssueLabels: async () => [QUEUED_LABEL, IN_PROGRESS_LABEL],
    };
    expect((await createGithubQueue({ client: racing, ...opts }).clear()).entries).toEqual([
      { issue: 4, lanes: [], outcome: 'skipped', reason: `claimed (${IN_PROGRESS_LABEL})` },
    ]);
    expect(calls).not.toContain('removeLabel');
  });

  it('records a per-issue failure and keeps going', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: [QUEUED_LABEL, laneLabel('daw')] },
      { number: 2, labels: [QUEUED_LABEL] },
    ]);
    const flaky: QueueGitHubClient = {
      ...client,
      removeLabel: async (input) => {
        if (input.issue_number === 1) throw new Error('boom');
        await client.removeLabel(input);
      },
    };
    const result = await createGithubQueue({ client: flaky, ...opts }).clear();
    expect(result.entries).toEqual([
      { issue: 1, lanes: ['daw'], outcome: 'failed', reason: 'boom' },
      { issue: 2, lanes: [], outcome: 'cleared' },
    ]);
    expect(result).toMatchObject({ cleared: 1, skipped: 0, failed: 1 });
    expect(labelsOf(state, 2)).toEqual([]);
  });

  it('stringifies non-Error failures', async () => {
    const { client } = createFakeStore([{ number: 1, labels: [QUEUED_LABEL] }]);
    const flaky: QueueGitHubClient = {
      ...client,
      getIssueLabels: async () => {
        throw 'nope';
      },
    };
    expect((await createGithubQueue({ client: flaky, ...opts }).clear()).entries).toEqual([
      { issue: 1, lanes: [], outcome: 'failed', reason: 'nope' },
    ]);
  });

  it('passes the issue title through', async () => {
    const { client } = createFakeStore([{ number: 7, labels: [QUEUED_LABEL] }]);
    expect((await createGithubQueue({ client: titled(client), ...opts }).clear()).entries).toEqual([
      { issue: 7, lanes: [], title: 'Hello', outcome: 'cleared' },
    ]);
  });

  it('returns an empty result without writes for an empty queue', async () => {
    const { client, calls } = createFakeStore([]);
    expect(await createGithubQueue({ client, ...opts }).clear()).toEqual({
      entries: [],
      cleared: 0,
      skipped: 0,
      failed: 0,
    });
    expect(calls).toEqual(['listOpenIssuesWithLabels']);
  });
});

describe('migrateLocalQueue', () => {
  it('applies queued, lane, and independent per-lane order labels in local-file order', async () => {
    const { client, createdLabels, state } = createFakeStore(
      [1055, 993, 200, 1056].map((number) => ({ number, labels: [] })),
    );
    const queue = queueFor(client);
    await queue.migrateLocalQueue([
      { lane: 'daw', issue: 1055, lineNo: 1 },
      { lane: 'daw', issue: 993, lineNo: 2 },
      { lane: 'docs', issue: 200, lineNo: 3 },
      { lane: 'daw', issue: 1056, lineNo: 4 },
    ]);
    expect(state.get(1055)).toEqual(new Set(queued('daw', 1)));
    expect(state.get(993)).toEqual(new Set(queued('daw', 2)));
    expect(state.get(200)).toEqual(new Set(queued('docs', 1)));
    expect(state.get(1056)).toEqual(new Set(queued('daw', 3)));
    expect(createdLabels).toEqual(
      new Set([
        QUEUED_LABEL,
        laneLabel('daw'),
        laneLabel('docs'),
        queueOrderLabel(1),
        queueOrderLabel(2),
        queueOrderLabel(3),
      ]),
    );
    expect(await queue.list('daw')).toEqual([1055, 993, 1056]);
  });

  it('uses the canonical GitHub lane label when local lane spellings collide', async () => {
    const { client, state } = createFakeStore([
      { number: 1055, labels: [] },
      { number: 993, labels: [] },
    ]);
    await queueFor(client).migrateLocalQueue([
      { lane: 'DAW', issue: 1055, lineNo: 1 },
      { lane: 'daw', issue: 993, lineNo: 2 },
    ]);
    expect(state.get(1055)).toEqual(new Set(queued('daw', 1)));
    expect(state.get(993)).toEqual(new Set(queued('daw', 2)));
  });
});

describe('planQueueMigration', () => {
  it('assigns one-based per-lane positions and matching label/spec order', () => {
    const steps = planQueueMigration([
      { lane: 'daw', issue: 1055, lineNo: 1 },
      { lane: 'docs', issue: 200, lineNo: 2 },
      { lane: 'daw', issue: 993, lineNo: 3 },
    ]);
    expect(steps.map(({ issue, lane, position, labels }) => ({ issue, lane, position, labels }))).toEqual([
      { issue: 1055, lane: 'daw', position: 1, labels: queued('daw', 1) },
      { issue: 200, lane: 'docs', position: 1, labels: queued('docs', 1) },
      { issue: 993, lane: 'daw', position: 2, labels: queued('daw', 2) },
    ]);
    for (const step of steps) expect(step.specs.map((s) => s.name)).toEqual(step.labels);
    expect(planQueueMigration([])).toEqual([]);
  });
});

describe('claimNext', () => {
  it('claims the explicitly first candidate even when its issue number is higher', async () => {
    const { client, state } = createFakeStore([
      { number: 1055, labels: queued('build', 1) },
      { number: 993, labels: queued('build', 2) },
    ]);
    expect(await queueFor(client).claimNext('build')).toEqual({ issue: 1055, decision: { kind: 'build' } });
    const labels = state.get(1055);
    expect(labels?.has(IN_PROGRESS_LABEL)).toBe(true);
    expect(labels?.has(claimedByLabel('aaa-1'))).toBe(true);
    expect(labels?.has(QUEUED_LABEL)).toBe(false);
  });

  it('mints a claim-expires label leaseMs in the future, ensured before it is applied', async () => {
    const { client, state, createdLabels } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const nowMs = 1_700_000_000_000;
    const leaseMs = 10 * 60 * 1000;
    await queueFor(client, { now: () => nowMs, leaseMs }).claimNext('build');
    const expiresLabel = claimExpiresLabel(Math.floor((nowMs + leaseMs) / 1000));
    expect(state.get(1)?.has(expiresLabel)).toBe(true);
    expect(createdLabels.has(expiresLabel)).toBe(true);
  });

  it('creates every taxonomy label on first claim and memoises on the next claim for the same lane', async () => {
    const { client, createdLabels, calls } = createFakeStore([
      { number: 1, labels: queued('build', 1) },
      { number: 2, labels: queued('build', 2) },
    ]);
    const queue = queueFor(client);
    await queue.claimNext('build');
    const specs = queueLabelSpecs('build', 'aaa-1');
    for (const spec of specs) expect(createdLabels.has(spec.name)).toBe(true);
    const ensureCallsAfterFirst = calls.filter((c) => c === 'ensureLabel').length;
    expect(ensureCallsAfterFirst).toBe(specs.length + 1);
    await queue.claimNext('build');
    expect(calls.filter((c) => c === 'ensureLabel').length).toBe(ensureCallsAfterFirst + 1);
  });

  it('skips a candidate already in progress, and returns null for an empty lane', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: [...queued('build', 1), IN_PROGRESS_LABEL] },
      { number: 2, labels: queued('build', 2) },
      { number: 3, labels: [QUEUED_LABEL, laneLabel('other')] },
    ]);
    const queue = queueFor(client);
    expect(await queue.claimNext('build')).toEqual({ issue: 2, decision: { kind: 'build' } });
    expect(state.get(1)?.has(claimedByLabel('aaa-1'))).toBe(false);
    expect(await queue.claimNext('empty')).toBeNull();
  });

  it('returns null when the only candidate is lost to another claimant', async () => {
    const { client } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const wrapped: QueueGitHubClient = {
      ...client,
      getIssueLabels: async (input) => [...(await client.getIssueLabels(input)), 'factory:claimed-by:aaa-0'],
    };
    expect(await queueFor(wrapped, { claimantId: 'zzz-1' }).claimNext('build')).toBeNull();
  });

  it('advances to the next candidate without removing when its own claim label is absent from the read-back', async () => {
    const { client } = createFakeStore([
      { number: 1, labels: queued('build', 1) },
      { number: 2, labels: queued('build', 2) },
    ]);
    let reads = 0;
    const removedNames: string[] = [];
    const wrapped: QueueGitHubClient = {
      ...client,
      getIssueLabels: async (input) => (++reads === 1 ? [] : client.getIssueLabels(input)),
      async removeLabel(input) {
        removedNames.push(input.name);
        return client.removeLabel(input);
      },
    };
    expect(await queueFor(wrapped).claimNext('build')).toEqual({ issue: 2, decision: { kind: 'build' } });
    expect(removedNames).not.toContain(claimedByLabel('aaa-1'));
  });

  it('runs preflight before mutating candidate claim labels', async () => {
    const { client, calls } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const preflight = async () => {
      expect(calls).not.toContain('addLabels');
      return { kind: 'build' as const };
    };
    await queueFor(client, { preflight }).claimNext('build');
    expect(calls.indexOf('addLabels')).toBeGreaterThan(calls.indexOf('listOpenIssuesWithLabels'));
  });

  it('holds deferred work out for this queue instance without retrying or claiming it', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: queued('build', 1) },
      { number: 2, labels: queued('build', 2) },
    ]);
    const preflightCalls: number[] = [];
    const queue = queueFor(client, {
      preflight: async (candidate) => {
        preflightCalls.push(candidate.number);
        return candidate.number === 1 ? { kind: 'defer' } : { kind: 'build' };
      },
    });
    expect(await queue.claimNext('build')).toEqual({ issue: 2, decision: { kind: 'build' } });
    expect(await queue.claimNext('build')).toBeNull();
    expect(preflightCalls).toEqual([1, 2]);
    expect(state.get(1)).toEqual(new Set(queued('build', 1)));
  });

  it('keeps an adopt decision in the CAS-verified claim record', async () => {
    const { client } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const decision = { kind: 'adopt' as const, branch: 'contributor/finished-work' };
    expect(await queueFor(client, { preflight: async () => decision }).claimNext('build')).toEqual({
      issue: 1,
      decision,
    });
  });

  it('does not remove another claimant when a parked decision loses the CAS', async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    let reads = 0;
    const wrapped: QueueGitHubClient = {
      ...client,
      async getIssueLabels(input) {
        if (++reads === 2) {
          state.get(1)!.add(claimedByLabel('aaa-0'));
          state.get(1)!.add(claimExpiresLabel(1_700_000_000));
        }
        return client.getIssueLabels(input);
      },
    };
    const queue = queueFor(wrapped, {
      claimantId: 'zzz-1',
      preflight: async () => ({ kind: 'park', reason: 'CI verdict unavailable' }),
    });
    expect(await queue.claimNext('build')).toBeNull();
    expect(state.get(1)).toEqual(
      new Set([...queued('build', 1), IN_PROGRESS_LABEL, claimedByLabel('aaa-0'), claimExpiresLabel(1_700_000_000)]),
    );
  });

  it('rechecks eligibility after preflight before claiming', async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const queue = queueFor(client, {
      claimantId: 'zzz-1',
      preflight: async () => {
        state.get(1)?.add(IN_PROGRESS_LABEL);
        state.get(1)?.add(claimedByLabel('aaa-0'));
        return { kind: 'build' };
      },
    });
    expect(await queue.claimNext('build')).toBeNull();
    expect(state.get(1)).toEqual(new Set([...queued('build', 1), IN_PROGRESS_LABEL, claimedByLabel('aaa-0')]));
  });
});

describe('simulated concurrent claimNext (race)', () => {
  it.each([
    ['two issues', [1, 2]],
    ['a single contended issue', [1]],
  ])('the lexicographically smallest claim wins with %s', async (_name, issues) => {
    const { client, state } = createFakeStore(issues.map((n) => ({ number: n, labels: queued('build', n) })));
    const [resultA, resultB] = await Promise.all([
      queueFor(client).claimNext('build'),
      queueFor(client, { claimantId: 'zzz-2' }).claimNext('build'),
    ]);
    expect(resultA).toEqual({ issue: 1, decision: { kind: 'build' } });
    if (issues.length === 1) expect(resultB).toBeNull();
    else expect([2, null]).toContain(resultB?.issue ?? null);
    expect(labelsOf(state, 1).filter((l) => l.startsWith(CLAIMED_BY_LABEL_PREFIX))).toEqual([claimedByLabel('aaa-1')]);
  });
});

describe('heartbeat', () => {
  it("refreshes this claimant's lease, replacing the old expiry label with a later one", async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    let nowMs = 1_700_000_000_000;
    const leaseMs = 10 * 60 * 1000;
    const queue = queueFor(client, { now: () => nowMs, leaseMs });
    await queue.claimNext('build');
    expect(state.get(1)?.has(claimExpiresLabel(Math.floor((nowMs + leaseMs) / 1000)))).toBe(true);
    nowMs += 5 * 60 * 1000;
    expect(await queue.heartbeat(1)).toBe(true);
    expect(labelsOf(state, 1).filter((l) => l.startsWith(CLAIM_EXPIRES_LABEL_PREFIX))).toEqual([
      claimExpiresLabel(Math.floor((nowMs + leaseMs) / 1000)),
    ]);
  });

  it('is a no-op and returns false when this claimant no longer holds the issue', async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: [QUEUED_LABEL] }]);
    expect(await queueFor(client).heartbeat(1)).toBe(false);
    expect(hasPrefix(labelsOf(state, 1), CLAIM_EXPIRES_LABEL_PREFIX)).toBe(false);
  });

  it('does not refresh a lease minted by a different claimant', async () => {
    const { client, state } = createFakeStore([
      { number: 1, labels: [IN_PROGRESS_LABEL, claimedByLabel('other-1'), claimExpiresLabel(1_700_000_000)] },
    ]);
    expect(await queueFor(client).heartbeat(1)).toBe(false);
    expect(state.get(1)?.has(claimExpiresLabel(1_700_000_000))).toBe(true);
  });
});

describe('release', () => {
  it('restores factory:queued after a claim, and the issue becomes claimable again', async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const queue = queueFor(client);
    await queue.claimNext('build');
    await queue.release(1);
    const labels = labelsOf(state, 1);
    expect(labels).toContain(QUEUED_LABEL);
    expect(labels).toContain(queueOrderLabel(1));
    expect(labels).not.toContain(IN_PROGRESS_LABEL);
    expect(hasPrefix(labels, CLAIMED_BY_LABEL_PREFIX)).toBe(false);
    expect(hasPrefix(labels, CLAIM_EXPIRES_LABEL_PREFIX)).toBe(false);
    expect(await queue.claimNext('build')).toEqual({ issue: 1, decision: { kind: 'build' } });
  });

  it("release(issue, 'parked') leaves factory:parked and removes queued/in-progress/claim labels", async () => {
    const { client, state } = createFakeStore([{ number: 1, labels: queued('build', 1) }]);
    const queue = queueFor(client);
    await queue.claimNext('build');
    await queue.release(1, 'parked');
    const labels = labelsOf(state, 1);
    expect(labels).toContain(PARKED_LABEL);
    for (const gone of [QUEUED_LABEL, queueOrderLabel(1), IN_PROGRESS_LABEL]) expect(labels).not.toContain(gone);
    expect(hasPrefix(labels, CLAIMED_BY_LABEL_PREFIX)).toBe(false);
    expect(await queue.claimNext('build')).toBeNull();
  });

  it.each([
    ['queued issue', [QUEUED_LABEL], undefined],
    ['label-free issue', [], 'done' as const],
  ])('never removes an absent label or adds a redundant one (%s)', async (_name, labels, outcome) => {
    const { client, state, calls } = createFakeStore([{ number: 1, labels }]);
    await queueFor(client).release(1, outcome);
    expect(state.get(1)).toEqual(new Set(labels));
    expect(calls.filter((c) => c === 'removeLabel' || c === 'addLabels')).toEqual([]);
  });

  it("release(issue, 'done') strips queue-state labels, keeps the lane label, and adds nothing", async () => {
    const { client, state, calls } = createFakeStore([
      {
        number: 1,
        labels: [QUEUED_LABEL, IN_PROGRESS_LABEL, claimedByLabel('aaa-1'), laneLabel('app'), queueOrderLabel(1)],
      },
    ]);
    await queueFor(client).release(1, 'done');
    expect(labelsOf(state, 1)).toEqual([laneLabel('app')]);
    expect(calls.filter((c) => c === 'addLabels')).toEqual([]);
  });
});

describe('enqueue', () => {
  const queuedResult = (issue: number, lane: string, position: number) => ({
    issue,
    outcome: 'queued',
    position,
    labelsAdded: queued(lane, position),
    labelsCreated: [],
  });

  it("appends after the lane's current max order position", async () => {
    const { client, state, createdLabels } = createFakeStore([{ number: 5, labels: queued('daw', 2) }]);
    expect(await queueFor(client).enqueue('daw', [10, 11])).toEqual([
      queuedResult(10, 'daw', 3),
      queuedResult(11, 'daw', 4),
    ]);
    expect(state.get(10)).toEqual(new Set(queued('daw', 3)));
    expect(state.get(11)).toEqual(new Set(queued('daw', 4)));
    expect(createdLabels).toEqual(new Set([QUEUED_LABEL, laneLabel('daw'), queueOrderLabel(3), queueOrderLabel(4)]));
  });

  it('starts at position 1 for an empty lane, ensuring each label before applying it', async () => {
    const { client, calls } = createFakeStore([{ number: 5, labels: [] }]);
    expect(await queueFor(client).enqueue('docs', [5])).toEqual([queuedResult(5, 'docs', 1)]);
    expect(calls.indexOf('ensureLabel')).toBeLessThan(calls.indexOf('addLabels'));
  });

  it('skips an already-ordered issue, omitting position for a malformed order label', async () => {
    const { client, state } = createFakeStore([
      { number: 7, labels: queued('daw', 1) },
      { number: 8, labels: ['factory:order:abc'] },
    ]);
    expect(await queueFor(client).enqueue('daw', [7, 8])).toEqual([
      { issue: 7, outcome: 'already-queued', position: 1, labelsAdded: [], labelsCreated: [] },
      { issue: 8, outcome: 'already-queued', labelsAdded: [], labelsCreated: [] },
    ]);
    expect(state.get(7)).toEqual(new Set(queued('daw', 1)));
  });

  it('reports labelsCreated only for labels ensureLabel created, and labelsAdded excluding present labels', async () => {
    const { client } = createFakeStore([{ number: 1, labels: [QUEUED_LABEL] }]);
    const wrapped: QueueGitHubClient = {
      ...client,
      async ensureLabel(input) {
        await client.ensureLabel(input);
        return input.name !== QUEUED_LABEL;
      },
    };
    const [result] = await queueFor(wrapped).enqueue('daw', [1]);
    expect(result?.labelsCreated).toEqual([laneLabel('daw'), queueOrderLabel(1)]);
    expect(result?.labelsAdded).toEqual([laneLabel('daw'), queueOrderLabel(1)]);
  });

  it('isolates a per-issue failure without aborting the rest of the batch', async () => {
    const { client, state } = createFakeStore([
      { number: 99, labels: [] },
      { number: 100, labels: [] },
    ]);
    const wrapped: QueueGitHubClient = {
      ...client,
      async addLabels(input) {
        if (input.issue_number === 99) throw new Error('boom');
        return client.addLabels(input);
      },
    };
    expect(await queueFor(wrapped).enqueue('daw', [99, 100])).toEqual([
      { issue: 99, outcome: 'failed', detail: 'boom' },
      queuedResult(100, 'daw', 1),
    ]);
    expect(state.get(100)).toEqual(new Set(queued('daw', 1)));
  });
});

describe('lanes', () => {
  it('returns sorted distinct lane slugs from queued issues, omitting lane-less issues', async () => {
    const { client } = createFakeStore([
      { number: 1, labels: [QUEUED_LABEL, laneLabel('infra')] },
      { number: 2, labels: [QUEUED_LABEL, laneLabel('app')] },
      { number: 3, labels: [QUEUED_LABEL, laneLabel('app')] },
      { number: 4, labels: [QUEUED_LABEL] },
    ]);
    expect(await queueFor(client).lanes()).toEqual(['app', 'infra']);
    expect(await queueFor(createFakeStore([]).client).lanes()).toEqual([]);
  });
});

describe('createOctokitQueueClient', () => {
  it('lists open issues with the given labels, dropping pull requests and normalising label shapes', async () => {
    const captured: Record<string, unknown> = {};
    const octokit: any = {
      paginate: async (fn: (input: unknown) => Promise<{ data: unknown[] }>, input: unknown) => (await fn(input)).data,
      rest: {
        issues: {
          listForRepo: async (input: unknown) => {
            captured.listForRepo = input;
            return {
              data: [
                { number: 1, title: 'Build the thing', labels: ['factory:queued', { name: 'factory:lane:build' }] },
                { number: 2, labels: [{ name: '' }, { name: undefined }], pull_request: {} },
                { number: 3, labels: ['factory:queued'] },
              ],
            };
          },
        },
      },
    };
    const result = await createOctokitQueueClient(octokit).listOpenIssuesWithLabels({
      owner: 'o',
      repo: 'r',
      labels: ['factory:queued'],
    });
    expect(captured.listForRepo).toEqual({
      owner: 'o',
      repo: 'r',
      state: 'open',
      labels: 'factory:queued',
      per_page: 100,
    });
    expect(result).toEqual([
      { number: 1, labels: ['factory:queued', 'factory:lane:build'], title: 'Build the thing' },
      { number: 3, labels: ['factory:queued'] },
    ]);
  });

  it('passes label reads and writes straight through to octokit.rest.issues', async () => {
    const captured: Record<string, unknown> = {};
    const capture = (name: string, data?: unknown) => async (input: unknown) => {
      captured[name] = input;
      return { data };
    };
    const octokit: any = {
      rest: {
        issues: {
          listLabelsOnIssue: capture('listLabelsOnIssue', [
            { name: 'factory:queued' },
            { name: 'factory:in-progress' },
          ]),
          addLabels: capture('addLabels'),
          removeLabel: capture('removeLabel'),
          createLabel: capture('createLabel'),
        },
      },
    };
    const client = createOctokitQueueClient(octokit);
    const label = { owner: 'o', repo: 'r', name: 'factory:queued', color: '0e8a16', description: 'desc' };
    expect(await client.getIssueLabels({ owner: 'o', repo: 'r', issue_number: 9 })).toEqual([
      'factory:queued',
      'factory:in-progress',
    ]);
    await client.addLabels({ owner: 'o', repo: 'r', issue_number: 3, labels: ['factory:in-progress'] });
    await client.removeLabel({ owner: 'o', repo: 'r', issue_number: 3, name: 'factory:queued' });
    await expect(client.ensureLabel(label)).resolves.toBe(true);
    expect(captured).toEqual({
      listLabelsOnIssue: { owner: 'o', repo: 'r', issue_number: 9, per_page: 100 },
      addLabels: { owner: 'o', repo: 'r', issue_number: 3, labels: ['factory:in-progress'] },
      removeLabel: { owner: 'o', repo: 'r', issue_number: 3, name: 'factory:queued' },
      createLabel: label,
    });
  });

  it.each([
    [422, 'resolves', false],
    [500, 'rejects', { status: 500 }],
  ] as const)('ensureLabel on a %s error %s', async (status, mode, expected) => {
    const octokit: any = {
      rest: {
        issues: {
          createLabel: async () => {
            throw { status };
          },
        },
      },
    };
    const pending = createOctokitQueueClient(octokit).ensureLabel({
      owner: 'o',
      repo: 'r',
      name: 'x',
      color: '0e8a16',
      description: 'd',
    });
    if (mode === 'resolves') await expect(pending).resolves.toBe(expected);
    else await expect(pending).rejects.toEqual(expected);
  });
});
