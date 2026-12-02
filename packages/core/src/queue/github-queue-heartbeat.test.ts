import { describe, expect, it } from 'vitest';

import {
  claimedByLabel,
  claimExpiresLabel,
  CLAIM_EXPIRES_LABEL_PREFIX,
  createGithubQueue,
  IN_PROGRESS_LABEL,
  laneLabel,
  PARKED_LABEL,
  QUEUED_LABEL,
  queueOrderLabel,
  type QueueGitHubClient,
} from './github-queue.js';
import { createFakeStore } from '../test-support/fake-queue-store.js';
import { releaseStaleClaims } from './stale-claims.js';

describe('heartbeat interleaved with release', () => {
  function interleaved(client: QueueGitHubClient): {
    client: typeof client;
    arm: (action: () => Promise<void>) => void;
  } {
    let action: (() => Promise<void>) | null = null;
    const wrapped: typeof client = {
      ...client,
      async ensureLabel(params) {
        if (params.name.startsWith(CLAIM_EXPIRES_LABEL_PREFIX) && action) {
          const run = action;
          action = null;
          await run();
        }
        return client.ensureLabel(params);
      },
    };
    return {
      client: wrapped,
      arm: (fn) => {
        action = fn;
      },
    };
  }

  it('heartbeat after release does not re-add claim-expires', async () => {
    const store = createFakeStore([{ number: 42, labels: [QUEUED_LABEL, laneLabel('build'), queueOrderLabel(1)] }]);
    const hook = interleaved(store.client);
    const queue = createGithubQueue({ client: hook.client, owner: 'o', repo: 'r', claimantId: 'aaa-1' });
    await queue.claimNext('build');
    hook.arm(() => queue.release(42, 'parked'));
    const refreshed = await queue.heartbeat(42);
    const labels = store.state.get(42) ?? new Set<string>();
    expect(refreshed).toBe(false);
    expect([...labels].some((l) => l.startsWith(CLAIM_EXPIRES_LABEL_PREFIX))).toBe(false);
    expect(labels.has(IN_PROGRESS_LABEL)).toBe(false);
    expect(labels.has(PARKED_LABEL)).toBe(true);
  });

  it.each([claimedByLabel('aaa-1'), IN_PROGRESS_LABEL])(
    'does not renew when %s is gone on the fresh read',
    async (gone) => {
      const store = createFakeStore([
        { number: 1, labels: [IN_PROGRESS_LABEL, claimedByLabel('aaa-1'), claimExpiresLabel(1_700_000_000)] },
      ]);
      const hook = interleaved(store.client);
      const queue = createGithubQueue({ client: hook.client, owner: 'o', repo: 'r', claimantId: 'aaa-1' });
      hook.arm(async () => void store.state.get(1)?.delete(gone));
      expect(await queue.heartbeat(1)).toBe(false);
      expect([...(store.state.get(1) ?? [])].filter((l) => l.startsWith(CLAIM_EXPIRES_LABEL_PREFIX))).toEqual([
        claimExpiresLabel(1_700_000_000),
      ]);
    },
  );
});

describe('heartbeat fault injection', () => {
  const NOW = 1_700_000_000_000;
  const expiryOf = (labels: Iterable<string>) => [...labels].filter((l) => l.startsWith(CLAIM_EXPIRES_LABEL_PREFIX));
  const assertLeaseInvariant = (labels: Set<string>) => {
    const claimed = labels.has(IN_PROGRESS_LABEL) && [...labels].some((l) => l.startsWith('factory:claimed-by:'));
    if (claimed) expect(expiryOf(labels).length).toBeGreaterThan(0);
  };
  const oldLease = claimExpiresLabel(1_700_000_000);
  const seeded = () =>
    createFakeStore([
      { number: 1, labels: [IN_PROGRESS_LABEL, claimedByLabel('aaa-1'), oldLease, 'factory:lane:build'] },
    ]);

  it('keeps a lease when the renewal addLabels throws, and releaseStaleClaims frees the issue after expiry', async () => {
    const store = seeded();
    const client: QueueGitHubClient = {
      ...store.client,
      async addLabels() {
        throw new Error('boom');
      },
    };
    const queue = createGithubQueue({ client, owner: 'o', repo: 'r', claimantId: 'aaa-1', now: () => NOW + 60_000 });
    await expect(queue.heartbeat(1)).rejects.toThrow('boom');
    const labels = store.state.get(1) ?? new Set<string>();
    expect(expiryOf(labels)).toEqual([oldLease]);
    assertLeaseInvariant(labels);
    const results = await releaseStaleClaims({
      client: store.client,
      owner: 'o',
      repo: 'r',
      now: () => NOW + 86_400_000,
    });
    expect(results.map((r) => r.released)).toEqual([true]);
    expect(labels.has(QUEUED_LABEL)).toBe(true);
    expect(labels.has(IN_PROGRESS_LABEL)).toBe(false);
    expect(expiryOf(labels)).toEqual([]);
  });

  it('keeps a lease when removing the old lease throws', async () => {
    const store = seeded();
    const client: QueueGitHubClient = {
      ...store.client,
      async removeLabel(input) {
        if (input.name.startsWith(CLAIM_EXPIRES_LABEL_PREFIX)) throw new Error('boom');
        return store.client.removeLabel(input);
      },
    };
    const leaseMs = 10 * 60 * 1000;
    const queue = createGithubQueue({ client, owner: 'o', repo: 'r', claimantId: 'aaa-1', now: () => NOW, leaseMs });
    await expect(queue.heartbeat(1)).rejects.toThrow('boom');
    const labels = store.state.get(1) ?? new Set<string>();
    expect(labels.has(claimExpiresLabel(Math.floor((NOW + leaseMs) / 1000)))).toBe(true);
    assertLeaseInvariant(labels);
  });

  it('leaves exactly the new lease when the renewal mints the same label name', async () => {
    const store = createFakeStore([{ number: 1, labels: [QUEUED_LABEL, laneLabel('build'), queueOrderLabel(1)] }]);
    const queue = createGithubQueue({
      client: store.client,
      owner: 'o',
      repo: 'r',
      claimantId: 'aaa-1',
      now: () => NOW,
    });
    await queue.claimNext('build');
    const claimLease = expiryOf(store.state.get(1) ?? []);
    expect(await queue.heartbeat(1)).toBe(true);
    expect(claimLease).toHaveLength(1);
    expect(expiryOf(store.state.get(1) ?? [])).toEqual(claimLease);
  });
});
