import { existsSync, readFileSync, rmSync } from 'node:fs';

import { getFactoryPaths, workKeyFromIssue } from '@on-par/factory-core';
import {
  landDeferredFile,
  publishParkComment,
  savePrRunState,
  upsertLandDeferred,
  type PrRunState,
} from '@on-par/factory-core/internal';
import { describe, expect, it, vi } from 'vitest';

import { statusJsonSchema } from './json-contract.js';
import { formatNeedsYouSection, readNeedsYou } from './status-needs-you.js';
import { h, installShipHarness, logged, runMainWith } from './test-support/ship-harness.js';

installShipHarness();

const runMain = (...args: string[]) => runMainWith(undefined, ...args);

const SELF = { id: 7, login: 'factory-bot', type: 'User' };

async function writtenBody(write: (octokit: any) => Promise<unknown>): Promise<string> {
  let body = '';
  await write({
    rest: {
      users: { getAuthenticated: async () => ({ data: SELF }) },
      issues: {
        listComments: async () => ({ data: [] }),
        listLabelsOnIssue: async () => ({ data: [] }),
        createComment: async (args: { body: string }) => ((body = args.body), { data: { id: 1 } }),
      },
    },
  });
  return body;
}

const parkBody = async (issue: number, reason: 'ci-failed' | 'held'): Promise<string> =>
  writtenBody((octokit) =>
    publishParkComment({
      octokit,
      repo: 'o/r',
      input: { issue: workKeyFromIssue(issue), reason, message: 'why', runId: 'run-1', branch: `factory/${issue}-x` },
    }),
  );

const reviewBody = async (issue: number, prNumber: number): Promise<string> => {
  const state: PrRunState = {
    version: 1,
    key: workKeyFromIssue(issue),
    prNumber,
    status: 'awaiting-review',
    spec: { sha256: '', summary: '' },
    checkRework: { used: 0, cap: 3 },
    reviewRework: { used: 0, cap: 3 },
    handledReviewIds: [],
    handledCommentIds: [],
    rounds: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return writtenBody((octokit) => savePrRunState({ octokit, repo: 'o/r', prNumber, state }));
};

function stubGitHub(issues: unknown[], pulls: unknown[], comments: Record<number, string[] | Error>): void {
  h.octokit.rest.users.getAuthenticated = vi.fn(async () => ({ data: SELF })) as never;
  h.octokit.rest.issues.listForRepo = vi.fn(async ({ labels }: any) => ({
    data: labels === 'factory:parked' ? issues : [],
  })) as never;
  h.octokit.rest.pulls.list = vi.fn(async ({ state }: any) => ({ data: state === 'open' ? pulls : [] })) as never;
  h.octokit.rest.issues.listComments = vi.fn(async ({ issue_number }: any) => {
    const found = comments[issue_number] ?? [];
    if (found instanceof Error) throw found;
    return { data: found.map((body, i) => ({ id: issue_number * 10 + i, user: SELF, body })) };
  }) as never;
}

const PARKED_10_AND_HELD_11 = [
  { number: 10, labels: [{ name: 'factory:parked' }] },
  { number: 11, labels: [{ name: 'factory:parked' }, { name: 'factory:needs-design' }] },
];

async function expectNeedsYou(rows: unknown[], section: string): Promise<void> {
  await runMain('status', '--json');
  const json = JSON.parse(logged().trim());
  expect(json.needsYou).toEqual(rows);
  expect(statusJsonSchema.parse(json)).toEqual(json);

  vi.mocked(console.log).mockClear();
  await runMain('status');
  const out = logged();
  expect(out.slice(out.indexOf('== Needs you =='), out.indexOf('== Queue =='))).toContain(section);
}

describe('factory status Needs you (#4389)', () => {
  it('lists one parked, one held and one awaiting-review issue with state and reason', async () => {
    stubGitHub(
      PARKED_10_AND_HELD_11,
      [
        { number: 120, head: { ref: 'factory/12-review-me' } },
        { number: 121, head: { ref: 'feature/13-not-factory' } },
      ],
      {
        10: [await parkBody(10, 'ci-failed')],
        11: [await parkBody(11, 'held')],
        120: [await reviewBody(12, 120)],
      },
    );

    await expectNeedsYou(
      [
        { issue: 10, state: 'parked', reason: 'ci-failed', prNumber: null },
        { issue: 11, state: 'held', reason: 'held', prNumber: null },
        { issue: 12, state: 'awaiting-review', reason: 'PR #120 is waiting for review', prNumber: 120 },
      ],
      '#10 parked: ci-failed\n  #11 held: held\n  #12 awaiting-review: PR #120 is waiting for review',
    );
  });

  it('invents no rows when nothing is parked, held or awaiting review', async () => {
    stubGitHub([], [{ number: 120, head: { ref: 'factory/12-building' } }], {});

    await runMain('status', '--json');
    expect(JSON.parse(logged().trim()).needsYou).toEqual([]);

    vi.mocked(console.log).mockClear();
    await runMain('status');
    expect(logged()).toContain('== Needs you ==\n  (none)');
  });

  it('reports null and (unavailable) when GitHub cannot be read', async () => {
    h.octokit.rest.users.getAuthenticated = vi.fn(async () => {
      throw new Error('API down');
    }) as never;
    await runMain('status', '--json');
    expect(JSON.parse(logged().trim()).needsYou).toBeNull();
    expect(formatNeedsYouSection(null)).toEqual(['  (unavailable)']);
    expect(formatNeedsYouSection([{ issue: 5, state: 'parked', reason: null, prNumber: null }])).toEqual([
      '  #5 parked: (no park comment)',
    ]);
  });

  it('keeps a row with reason unavailable when one comment or run-state read fails, and keeps the other rows', async () => {
    stubGitHub(
      PARKED_10_AND_HELD_11,
      [
        { number: 120, head: { ref: 'factory/12-review-me' } },
        { number: 140, head: { ref: 'factory/14-unreadable' } },
      ],
      {
        10: [await parkBody(10, 'ci-failed')],
        11: new Error('comments 502'),
        120: [await reviewBody(12, 120)],
        140: new Error('comments 502'),
      },
    );

    await expectNeedsYou(
      [
        { issue: 10, state: 'parked', reason: 'ci-failed', prNumber: null },
        { issue: 11, state: 'parked', reason: 'reason unavailable', prNumber: null },
        { issue: 12, state: 'awaiting-review', reason: 'PR #120 is waiting for review', prNumber: 120 },
        { issue: 14, state: 'awaiting-review', reason: 'reason unavailable', prNumber: 140 },
      ],
      '#10 parked: ci-failed\n  #11 parked: reason unavailable\n  #12 awaiting-review: PR #120 is waiting for review\n  #14 awaiting-review: reason unavailable',
    );
  });

  it('logs one line per failed read to the events file with the number and status or code, and nothing secret', async () => {
    const secret = 'ghp_FAKEsecret0123456789abcdef';
    const failure = (fields: { status?: number; code?: string }) =>
      Object.assign(new Error(`Bad credentials ${secret}`), fields, {
        response: {
          url: `https://x-access-token:${secret}@api.github.com/repos/o/r`,
          headers: { authorization: `token ${secret}` },
          data: { message: `server body ${secret}` },
        },
        request: { headers: { authorization: `token ${secret}` } },
      });
    const failures = () => {
      const file = getFactoryPaths(h.repoRoot).events;
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => ({ line, event: JSON.parse(line) }))
        .filter(({ event }) => event.type === 'needs_you_read_failed');
    };
    stubGitHub(PARKED_10_AND_HELD_11, [{ number: 140, head: { ref: 'factory/14-unreadable' } }], {
      10: [await parkBody(10, 'ci-failed')],
      11: failure({ status: 502 }),
      140: failure({ code: 'ECONNRESET' }),
    });

    await runMain('status');
    expect(logged()).not.toContain('read failed');
    vi.mocked(console.log).mockClear();
    await runMain('status', '--json');
    expect(logged()).not.toContain('read failed');
    expect(JSON.parse(logged().trim()).needsYou).toHaveLength(3);

    h.octokit.rest.users.getAuthenticated = vi.fn(async () => {
      throw failure({ status: 401 });
    }) as never;
    vi.mocked(console.log).mockClear();
    await runMain('status', '--json');
    expect(JSON.parse(logged().trim()).needsYou).toBeNull();

    const logs = failures();
    expect(logs.map(({ event }) => [event.level, event.msg])).toEqual([
      ['debug', 'park comment read failed for #11 (status 502)'],
      ['debug', 'PR #140 run-state read failed for #14 (code ECONNRESET)'],
      ['debug', 'park comment read failed for #11 (status 502)'],
      ['debug', 'PR #140 run-state read failed for #14 (code ECONNRESET)'],
      ['warn', 'Needs you read unavailable (status 401)'],
    ]);
    for (const { line } of logs) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain('server body');
      expect(line).not.toContain('Bad credentials');
      expect(line).not.toMatch(/token|authorization|https?:/i);
    }
  });

  it('does not create .factory to log a failed read in an uninitialized repo', async () => {
    const root = getFactoryPaths(h.repoRoot).root;
    rmSync(root, { recursive: true, force: true });
    stubGitHub(PARKED_10_AND_HELD_11, [], { 10: [], 11: Object.assign(new Error('boom'), { status: 502 }) });

    await runMain('status');
    h.octokit.rest.users.getAuthenticated = vi.fn(async () => {
      throw Object.assign(new Error('boom'), { status: 401 });
    }) as never;
    await runMain('status');

    expect(logged()).toContain('reason unavailable');
    expect(existsSync(root)).toBe(false);
  });

  it('marks held only for a needs-design hold, matching the label case-insensitively', async () => {
    stubGitHub(
      [
        { number: 20, labels: [{ name: 'factory:parked' }, { name: ' Factory:Needs-Design ' }] },
        { number: 21, labels: [{ name: 'factory:parked' }, { name: 'factory:needs-design' }] },
        { number: 22, labels: [{ name: 'factory:parked' }, { name: 'factory:needs-design' }] },
      ],
      [],
      { 20: [await parkBody(20, 'held')], 21: [await parkBody(21, 'ci-failed')] },
    );
    expect(await readNeedsYou({ octokit: h.octokit, repo: 'o/r', prefix: 'factory/' })).toEqual([
      { issue: 20, state: 'held', reason: 'held', prNumber: null },
      { issue: 21, state: 'parked', reason: 'ci-failed', prNumber: null },
      { issue: 22, state: 'held', reason: null, prNumber: null },
    ]);
  });

  it('skips awaiting-review PRs the factory is still working on (active claim or land-deferred)', async () => {
    stubGitHub([], [{ number: 130, head: { ref: 'factory/13-deferred' } }], { 130: [await reviewBody(13, 130)] });
    expect(
      await readNeedsYou({ octokit: h.octokit, repo: 'o/r', prefix: 'factory/', factoryBusy: new Set([13]) }),
    ).toEqual([]);

    await upsertLandDeferred(landDeferredFile(getFactoryPaths(h.repoRoot)), {
      issue: 13,
      prNumber: 130,
      branch: 'factory/13-deferred',
      firstDeferredAt: Date.parse('2026-01-01T00:00:00Z'),
      deferrals: 1,
      nextRetryAt: Date.parse('2026-01-01T00:01:00Z'),
      lastMessage: 'base kept moving',
    });
    await runMain('status', '--json');
    expect(JSON.parse(logged().trim()).needsYou).toEqual([]);
  });

  it('reports null when the tracker is Linear, even though GitHub has a parked issue', async () => {
    stubGitHub([{ number: 10, labels: [{ name: 'factory:parked' }] }], [], {});
    h.factoryConfig = { ...h.factoryConfig, tracker: { kind: 'linear' } } as typeof h.factoryConfig;
    await runMain('status', '--json');
    expect(JSON.parse(logged().trim()).needsYou).toBeNull();
  });
});
