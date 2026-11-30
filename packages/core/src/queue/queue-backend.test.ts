import { describe, expect, it } from 'vitest';

import type { BlockedParkStore } from '../blockers/poller.js';
import {
  claimedByLabel,
  claimExpiresLabel,
  IN_PROGRESS_LABEL,
  laneLabel,
  PARKED_LABEL,
  QUEUED_LABEL,
  queueOrderLabel,
  type QueueGitHubClient,
} from './github-queue.js';
import { createFakeStore } from '../test-support/fake-queue-store.js';
import { toWorkKey, workKeyFromIssue } from '../work/work-key.js';
import { createGithubQueueBackend, createQueueBackend, UnsupportedQueueBackendError } from './queue-backend.js';

const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);
const now = () => NOW_MS;

const q = (n: number, lane: string, order: number) => ({
  number: n,
  labels: [QUEUED_LABEL, laneLabel(lane), queueOrderLabel(order)],
});
const backendFor = (client: QueueGitHubClient, extra: Partial<Parameters<typeof createGithubQueueBackend>[0]> = {}) =>
  createGithubQueueBackend({ client, owner: 'o', repo: 'r', claimantId: 'aaa-1', ...extra });

describe('createGithubQueueBackend', () => {
  it('claimNext delegates unchanged: claims the lower-order candidate as a WorkKey and flips its labels', async () => {
    const { client, state } = createFakeStore([q(1055, 'build', 1), q(993, 'build', 2)]);
    expect(await backendFor(client).claimNext('build')).toEqual({ key: '1055', decision: { kind: 'build' } });
    expect(state.get(1055)!.has(QUEUED_LABEL)).toBe(false);
    expect(state.get(1055)!.has(IN_PROGRESS_LABEL)).toBe(true);
    expect(state.get(1055)!.has(claimedByLabel('aaa-1'))).toBe(true);
  });

  it('release and heartbeat take a WorkKey: heartbeat renews and release returns the issue to factory:queued', async () => {
    const label = claimedByLabel('aaa-1');
    const { client, state } = createFakeStore([
      { number: 9, labels: [IN_PROGRESS_LABEL, label, laneLabel('build'), queueOrderLabel(1)] },
    ]);
    const backend = backendFor(client, { now });
    expect(await backend.heartbeat(workKeyFromIssue(9))).toBe(true);
    expect(state.get(9)!.has(claimExpiresLabel(NOW_SECONDS + 900))).toBe(true);
    await backend.release(workKeyFromIssue(9));
    expect(state.get(9)!.has(QUEUED_LABEL)).toBe(true);
    expect(state.get(9)!.has(IN_PROGRESS_LABEL)).toBe(false);
    expect(state.get(9)!.has(label)).toBe(false);
  });

  it('list returns WorkKeys in claim order per lane or across lanes, and lanes returns the lane names', async () => {
    const { client } = createFakeStore([q(20, 'build', 2), q(10, 'build', 1), q(30, 'docs', 1)]);
    const backend = backendFor(client);
    expect(await backend.list('build')).toEqual(['10', '20']);
    expect(await backend.list()).toEqual(['10', '20', '30']);
    expect(await backend.lanes()).toEqual(['build', 'docs']);
  });

  it('laneHead returns the lowest-order issue and its position, null for an empty lane', async () => {
    const backend = backendFor(createFakeStore([q(1055, 'build', 7), q(993, 'build', 3)]).client);
    expect(await backend.laneHead?.('build')).toEqual({ key: workKeyFromIssue(993), position: 3 });
    expect(await backend.laneHead?.('empty')).toBeNull();
  });

  it('reap() delegates unchanged: releases an expired-lease claim back to factory:queued', async () => {
    const claimedLabel = claimedByLabel('other-claimant');
    const expiresLabel = claimExpiresLabel(NOW_SECONDS - 60);
    const { state, client } = createFakeStore([
      { number: 1, labels: [IN_PROGRESS_LABEL, claimedLabel, expiresLabel, laneLabel('build'), queueOrderLabel(1)] },
    ]);
    const backend = backendFor(client, { now });
    const results = await backend.reap();
    expect(results).toEqual([
      { issue: 1, label: expiresLabel, expiresAt: NOW_SECONDS - 60, released: true, outcome: 'released' },
    ]);
    expect(state.get(1)!.has(QUEUED_LABEL)).toBe(true);
  });

  it('pollBlockedParks() returns [] without a blockedParks store', async () => {
    expect(await backendFor(createFakeStore([]).client).pollBlockedParks()).toEqual([]);
  });

  it('pollBlockedParks() delegates to the poller with the configured store', async () => {
    const { client } = createFakeStore([{ number: 5, labels: [PARKED_LABEL] }]);
    const blockedParks: BlockedParkStore = {
      readParkComment: async () => undefined,
      updateComment: async () => {},
      listBlockedBy: async () => [],
      blockerEvidence: async () => ({ factoryFiled: false, mergedClosingPr: false }),
    };
    const backend = backendFor(client, { blockedParks });
    expect(await backend.pollBlockedParks()).toEqual([{ issue: 5, outcome: 'skipped', detail: 'no park comment' }]);
  });

  it('release refuses a non-numeric WorkKey before any GitHub call', async () => {
    const calls: string[] = [];
    const { client } = createFakeStore([]);
    const recording: QueueGitHubClient = {
      ...client,
      async addLabels() {
        calls.push('addLabels');
      },
      async removeLabel() {
        calls.push('removeLabel');
      },
    };
    const backend = backendFor(recording);
    await expect(backend.release(toWorkKey('PROJ-1'))).rejects.toThrow(/not a numeric/);
    await expect(backend.heartbeat(toWorkKey('PROJ-1'))).rejects.toThrow(/not a numeric/);
    expect(calls).toEqual([]);
  });
});

describe('createQueueBackend', () => {
  it('createQueueBackend builds the GitHub backend for kind github', async () => {
    const { client } = createFakeStore([{ number: 4, labels: [QUEUED_LABEL, laneLabel('build'), queueOrderLabel(1)] }]);
    const backend = createQueueBackend({ kind: 'github', github: { client, owner: 'o', repo: 'r', claimantId: 'a' } });

    expect(await backend.list('build')).toEqual(['4']);
  });

  it('createQueueBackend refuses an unsupported kind', () => {
    const { client } = createFakeStore([]);
    const options = { kind: 'jira', github: { client, owner: 'o', repo: 'r' } };

    expect(() => createQueueBackend(options as never)).toThrow(UnsupportedQueueBackendError);
    expect(() => createQueueBackend(options as never)).toThrow(
      'unsupported queue backend "jira" — supported: github, linear',
    );
  });
});
