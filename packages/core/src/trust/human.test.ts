import { describe, expect, it, vi } from 'vitest';

import type { FactoryEvent } from '../types/index.js';
import {
  fetchHumanEventSources,
  hasUnresolvedPark,
  HUMAN_EVENT_TYPES,
  isHumanEvent,
  factoryPrBranchPrefixes,
  type PrSource,
  reconstructHumanEvents,
  reconstructWithHumanEvents,
} from './human.js';

function event(overrides: Partial<FactoryEvent> = {}): FactoryEvent {
  return {
    ts: '2026-07-20T00:00:00.000Z',
    type: 'issue-title',
    issue: '1',
    msg: '',
    ...overrides,
  };
}

function prSource(overrides: Partial<PrSource> = {}): PrSource {
  return {
    issue: '1',
    prNumber: 42,
    commits: [],
    approvals: [],
    mergedAt: null,
    closedAt: null,
    ...overrides,
  };
}

describe('HUMAN_EVENT_TYPES / isHumanEvent', () => {
  it('recognizes all five human-* event types and rejects others', () => {
    expect(HUMAN_EVENT_TYPES.size).toBe(5);
    for (const type of [
      'human-approved',
      'human-edited',
      'human-restarted',
      'human-merged',
      'human-abandoned',
    ] as const) {
      expect(isHumanEvent(event({ type }))).toBe(true);
    }
    expect(isHumanEvent(event({ type: 'merged' }))).toBe(false);
  });
});

describe('reconstructHumanEvents', () => {
  const window = [
    event({ issue: '1', type: 'build', phase: 'build', ts: '2026-07-20T00:00:00.000Z' }),
    event({ issue: '1', type: 'ship', phase: 'build', ts: '2026-07-20T00:10:00.000Z' }),
  ];
  const commitAt = (ts: string) => [{ sha: 'abcdef1234567', author: 'alice', ts }];

  it('emits human-edited for a commit after the factory work window', () => {
    const events = reconstructHumanEvents([prSource({ commits: commitAt('2026-07-20T00:20:00.000Z') })], window);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'human-edited',
      issue: '1',
      actor: 'alice',
      msg: 'commit abcdef1 pushed after factory work ended',
    });
  });

  it.each<[string, Partial<PrSource>, FactoryEvent[]]>([
    ['a commit inside the factory window', { commits: commitAt('2026-07-20T00:05:00.000Z') }, window],
    ['a commit with no factory window for the issue', { commits: commitAt('2026-07-20T00:20:00.000Z') }, []],
    [
      'a merge the factory already logged',
      { mergedAt: '2026-07-20T01:00:00.000Z', mergedBy: 'bob' },
      [event({ issue: '1', type: 'merged', ts: '2026-07-20T01:00:00.000Z' })],
    ],
    ['a non-numeric issue', { issue: 'all', closedAt: '2026-07-20T02:00:00.000Z' }, []],
    [
      'an event already present in the log',
      { closedAt: '2026-07-20T02:00:00.000Z' },
      [
        event({
          issue: '1',
          type: 'human-abandoned',
          msg: 'PR #42 closed without merge',
          ts: '2026-07-20T02:00:00.000Z',
        }),
      ],
    ],
  ])('emits nothing for %s', (_n, overrides, logEvents) => {
    expect(reconstructHumanEvents([prSource(overrides)], logEvents)).toEqual([]);
  });

  it.each<[Partial<PrSource>, FactoryEvent['type'], string, string, string]>([
    [
      { mergedAt: '2026-07-20T01:00:00.000Z', mergedBy: 'bob' },
      'human-merged',
      '2026-07-20T01:00:00.000Z',
      'bob',
      'PR #42 merged by a human, not the factory',
    ],
    [
      { approvals: [{ actor: 'carol', ts: '2026-07-20T00:30:00.000Z' }] },
      'human-approved',
      '2026-07-20T00:30:00.000Z',
      'carol',
      'PR #42 review approved',
    ],
    [
      { closedAt: '2026-07-20T02:00:00.000Z' },
      'human-abandoned',
      '2026-07-20T02:00:00.000Z',
      'unknown',
      'PR #42 closed without merge',
    ],
  ])('emits %o as %s', (overrides, type, ts, actor, msg) => {
    expect(reconstructHumanEvents([prSource(overrides)], [])).toEqual([{ ts, type, issue: '1', actor, msg }]);
  });
});

describe('hasUnresolvedPark', () => {
  const at = (type: FactoryEvent['type'], ts = '2026-07-20T00:00:00.000Z') => event({ issue: '1', type, ts });

  it.each<[string, FactoryEvent[], boolean]>([
    ['parked with no later merge', [at('parked')], true],
    ['parked then merged', [at('parked'), at('merged', '2026-07-20T01:00:00.000Z')], false],
    ['no park-ish events', [at('issue-title')], false],
    ['fail with no later merge', [at('fail')], true],
    ['timeout', [at('timeout')], true],
    ['conflict', [at('conflict')], true],
    ['ci-failed with no later merge', [at('ci-failed')], true],
  ])('%s → %s', (_n, events, expected) => {
    expect(hasUnresolvedPark(events, '1')).toBe(expected);
  });
});

describe('fetchHumanEventSources', () => {
  const openPr = (number: number, ref: string) => ({
    number,
    head: { ref },
    state: 'open',
    merged_at: null,
    closed_at: null,
  });
  function makeClient(overrides: Partial<Record<string, any>> = {}) {
    return {
      rest: {
        pulls: {
          list: vi.fn().mockResolvedValue({ data: [] }),
          get: vi.fn().mockResolvedValue({ data: { merged_by: { login: 'bob' } } }),
          listCommits: vi.fn().mockResolvedValue({ data: [] }),
          listReviews: vi.fn().mockResolvedValue({ data: [] }),
          ...overrides,
        },
      },
    };
  }

  it.each([new Set(['1', '2', '3']), null])(
    'matches the resolved prefix but not legacy ship-it/ branches (issue filter %o)',
    async (filter) => {
      const client = makeClient({
        list: vi.fn().mockResolvedValue({
          data: [openPr(1, 'factory/1-a'), openPr(2, 'ship-it/2-b'), openPr(3, 'other/3-c')],
        }),
      });
      const sources = await fetchHumanEventSources(client, 'owner', 'repo', filter, 'factory');
      expect(sources.map((s) => s.issue).sort()).toEqual(['1']);
    },
  );

  it('filters to factory/<n>- branches within the issue set', async () => {
    const client = makeClient({
      list: vi.fn().mockResolvedValue({
        data: [openPr(1, 'factory/1-do-thing'), openPr(2, 'factory/2-other-thing'), openPr(3, 'not-a-factory-branch')],
      }),
    });
    const sources = await fetchHumanEventSources(client, 'owner', 'repo', new Set(['1']));
    expect(sources.map((s) => [s.issue, s.prNumber])).toEqual([['1', 1]]);
  });

  it('maps commit author login/name and the author date, and approvals filtered to APPROVED', async () => {
    const client = makeClient({
      list: vi.fn().mockResolvedValue({
        data: [{ number: 1, head: { ref: 'factory/1-do-thing' }, state: 'open', merged_at: null, closed_at: null }],
      }),
      listCommits: vi.fn().mockResolvedValue({
        data: [
          { sha: 'sha1', author: { login: 'alice' }, commit: { author: { date: '2026-07-20T00:00:00.000Z' } } },
          { sha: 'sha2', author: null, commit: { author: { name: 'Bob Local', date: '2026-07-20T00:01:00.000Z' } } },
        ],
      }),
      listReviews: vi.fn().mockResolvedValue({
        data: [
          { state: 'APPROVED', user: { login: 'carol' }, submitted_at: '2026-07-20T00:02:00.000Z' },
          { state: 'COMMENTED', user: { login: 'dave' }, submitted_at: '2026-07-20T00:03:00.000Z' },
        ],
      }),
    });

    const [source] = await fetchHumanEventSources(client, 'owner', 'repo', new Set(['1']));

    expect(source.commits).toEqual([
      { sha: 'sha1', author: 'alice', ts: '2026-07-20T00:00:00.000Z' },
      { sha: 'sha2', author: 'Bob Local', ts: '2026-07-20T00:01:00.000Z' },
    ]);
    expect(source.approvals).toEqual([{ actor: 'carol', ts: '2026-07-20T00:02:00.000Z' }]);
  });

  it('calls pulls.get only for merged PRs and surfaces merged_by', async () => {
    const getArgs: unknown[] = [];
    const get = async (a: unknown) => {
      getArgs.push(a);
      return { data: { merged_by: { login: 'eve' } } };
    };
    const client = makeClient({
      list: vi.fn().mockResolvedValue({
        data: [
          {
            number: 1,
            head: { ref: 'factory/1-do-thing' },
            state: 'closed',
            merged_at: '2026-07-20T01:00:00.000Z',
            closed_at: '2026-07-20T01:00:00.000Z',
          },
          { number: 2, head: { ref: 'factory/2-other' }, state: 'open', merged_at: null, closed_at: null },
        ],
      }),
      get,
    });

    const sources = await fetchHumanEventSources(client, 'owner', 'repo', new Set(['1', '2']));

    expect(getArgs).toEqual([{ owner: 'owner', repo: 'repo', pull_number: 1 }]);
    const merged = sources.find((s) => s.prNumber === 1)!;
    expect(merged.mergedAt).toBe('2026-07-20T01:00:00.000Z');
    expect(merged.mergedBy).toBe('eve');
    expect(merged.closedAt).toBeNull();
  });

  it('sets closedAt only when the PR closed without merge', async () => {
    const client = makeClient({
      list: vi.fn().mockResolvedValue({
        data: [
          {
            number: 1,
            head: { ref: 'factory/1-do-thing' },
            state: 'closed',
            merged_at: null,
            closed_at: '2026-07-20T01:00:00.000Z',
          },
        ],
      }),
    });

    const [source] = await fetchHumanEventSources(client, 'owner', 'repo', new Set(['1']));

    expect(source.closedAt).toBe('2026-07-20T01:00:00.000Z');
    expect(source.mergedAt).toBeNull();
  });

  it('stops paging on a short page', async () => {
    const pages: unknown[] = [];
    const client = makeClient({
      list: async (a: unknown) => {
        pages.push(a);
        return { data: [] };
      },
    });

    await fetchHumanEventSources(client, 'owner', 'repo', new Set(['1']));

    expect(pages).toHaveLength(1);
  });
});

describe('factoryPrBranchPrefixes (#2342)', () => {
  it('returns the configured slug and factory, deduped', () => {
    expect(factoryPrBranchPrefixes()).toEqual(['factory']);
    expect(factoryPrBranchPrefixes('factory')).toEqual(['factory']);
    expect(factoryPrBranchPrefixes('sf')).toEqual(['sf', 'factory']);
  });
});

describe('fetchHumanEventSources prefix matching (#2342)', () => {
  const pr = (number: number, ref: string | undefined) => ({
    number,
    head: ref === undefined ? undefined : { ref },
    state: 'open',
    merged_at: null,
    closed_at: null,
  });
  const makeClient = () => ({
    rest: {
      pulls: {
        list: vi.fn().mockResolvedValue({
          data: [pr(1, 'factory/1-a'), pr(2, 'ship-it/2-b'), pr(3, 'sf/3-c'), pr(4, 'feature/4-d'), pr(5, undefined)],
        }),
        get: vi.fn().mockResolvedValue({ data: { merged_by: null } }),
        listCommits: vi.fn().mockResolvedValue({ data: [] }),
        listReviews: vi.fn().mockResolvedValue({ data: [] }),
      },
    },
  });
  const issuesFor = async (prefixes?: string | readonly string[]) =>
    (await fetchHumanEventSources(makeClient(), 'o', 'r', null, prefixes)).map((s) => s.issue).sort();

  it('fetchHumanEventSources matches factory/ and the configured prefix, not ship-it/ (#2342)', async () => {
    expect(await issuesFor('sf')).toEqual(['1', '3']);
    expect(await issuesFor()).toEqual(['1']);
    expect(await issuesFor([])).toEqual(['1']);
    expect(await issuesFor(['sf'])).toEqual(['3']);
  });
});

describe('reconstructWithHumanEvents (#2342)', () => {
  it('merges reconstructed human events and passes only numeric issues to the fetcher', async () => {
    const events = [event({ issue: '1' }), event({ issue: 'all' })];
    const requested: ReadonlySet<string>[] = [];
    const fetchSources = async (ids: ReadonlySet<string>) => {
      requested.push(ids);
      return [prSource({ issue: '1', mergedAt: '2026-07-21T00:00:00.000Z', mergedBy: 'bob' })];
    };
    const res = await reconstructWithHumanEvents(events, fetchSources);
    expect(requested).toEqual([new Set(['1'])]);
    expect(res.partial).toBe(false);
    expect(res.error).toBeNull();
    expect(res.sources).toHaveLength(1);
    expect(res.events.some((e) => e.type === 'human-merged')).toBe(true);
  });

  it('returns the local events and partial:true when the fetch fails', async () => {
    const events = [event()];
    const res = await reconstructWithHumanEvents(events, () => Promise.reject(new Error('boom')));
    expect(res).toEqual({ events, sources: [], partial: true, error: 'boom' });
  });

  it('stringifies a non-Error rejection', async () => {
    const res = await reconstructWithHumanEvents([], () => Promise.reject('nope'));
    expect(res.partial).toBe(true);
    expect(res.error).toBe('nope');
  });
});
