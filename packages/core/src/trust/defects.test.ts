import { describe, expect, it } from 'vitest';

import type { FactoryEvent } from '../types/index.js';
import {
  DEFAULT_DEFECT_WINDOW_DAYS,
  type DefectSourceClient,
  type DefectSources,
  detectPostMergeDefects,
  fetchDefectSources,
  isDefectWindowClosed,
  type MergedPrRef,
  mergedPrRefs,
  type PrCommentSource,
  type RepoCommitSource,
  type RepoIssueSource,
} from './defects.js';
import type { PrSource } from './human.js';

const MERGED_AT = '2026-07-01T00:00:00.000Z';
const NOW_CLOSED = '2026-08-01T00:00:00.000Z';
const NOW_OPEN = '2026-07-05T00:00:00.000Z';

function event(overrides: Partial<FactoryEvent> = {}): FactoryEvent {
  return {
    ts: '2026-07-20T00:00:00.000Z',
    type: 'issue-title',
    issue: '1',
    msg: '',
    ...overrides,
  };
}

function mergedPr(overrides: Partial<MergedPrRef> = {}): MergedPrRef {
  return {
    issue: '1',
    prNumber: 77,
    mergedAt: MERGED_AT,
    mergeCommitSha: null,
    ...overrides,
  };
}

function commit(overrides: Partial<RepoCommitSource> = {}): RepoCommitSource {
  return {
    sha: 'deadbeef1234567',
    message: 'chore: unrelated commit',
    ts: '2026-07-10T00:00:00.000Z',
    ...overrides,
  };
}

function repoIssue(overrides: Partial<RepoIssueSource> = {}): RepoIssueSource {
  return {
    number: 200,
    title: '',
    body: '',
    createdAt: '2026-07-10T00:00:00.000Z',
    isPullRequest: false,
    ...overrides,
  };
}

function prComment(overrides: Partial<PrCommentSource> = {}): PrCommentSource {
  return {
    prNumber: 77,
    author: 'someone',
    body: '',
    ts: '2026-07-10T00:00:00.000Z',
    isBot: false,
    ...overrides,
  };
}

function sources(overrides: Partial<DefectSources> = {}): DefectSources {
  return {
    mergedPrs: [mergedPr()],
    commits: [],
    issues: [],
    comments: [],
    ...overrides,
  };
}

describe('isDefectWindowClosed', () => {
  const DAY = 24 * 60 * 60 * 1000;
  it.each([
    ['exactly mergedAt + windowDays', MERGED_AT, new Date(Date.parse(MERGED_AT) + 14 * DAY).toISOString(), true],
    ['one ms before close', MERGED_AT, new Date(Date.parse(MERGED_AT) + 14 * DAY - 1).toISOString(), false],
    ['unparseable mergedAt', 'not-a-date', NOW_CLOSED, false],
    ['unparseable now', MERGED_AT, 'not-a-date', false],
  ])('%s', (_n, mergedAt, now, expected) => {
    expect(isDefectWindowClosed(mergedAt, now, 14)).toBe(expected);
  });
});

describe('mergedPrRefs', () => {
  const pr = (overrides: Partial<PrSource>): PrSource => ({
    issue: '5',
    prNumber: 10,
    commits: [],
    approvals: [],
    mergedAt: MERGED_AT,
    closedAt: null,
    ...overrides,
  });

  it('keeps merged numeric-issue PRs with mergeCommitSha carried through, dropping unmerged and non-numeric', () => {
    expect(
      mergedPrRefs([pr({ mergeCommitSha: 'abc123' }), pr({ mergedAt: null }), pr({ issue: 'abc', prNumber: 11 })]),
    ).toEqual([{ issue: '5', prNumber: 10, mergedAt: MERGED_AT, mergeCommitSha: 'abc123' }]);
  });
});

describe('detectPostMergeDefects', () => {
  const IN = '2026-07-10T00:00:00.000Z';
  const defects = (result: FactoryEvent[]) => result.filter((e) => e.type === 'post-merge-defect');
  const broke = (overrides: Partial<PrCommentSource> = {}) =>
    prComment({ body: 'this broke the build', ts: IN, ...overrides });

  it('emits exactly one defect-window-closed event and no signals when the window is closed with no signals', () => {
    const result = detectPostMergeDefects(sources(), [], { now: NOW_CLOSED });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ type: 'defect-window-closed', issue: '1' });
  });

  it('emits nothing at all when the window is still open, even with a revert commit present', () => {
    const result = detectPostMergeDefects(
      sources({ commits: [commit({ message: 'Revert "fix thing" (#77)', ts: '2026-07-03T00:00:00.000Z' })] }),
      [],
      { now: NOW_OPEN },
    );
    expect(result).toEqual([]);
  });

  it.each<[string, Partial<DefectSources>, number]>([
    ['a revert commit naming the PR number', { commits: [commit({ message: 'Revert "fix thing (#77)"', ts: IN })] }, 1],
    [
      'a revert commit quoting the merge SHA',
      {
        mergedPrs: [mergedPr({ mergeCommitSha: 'abcdef1234567890' })],
        commits: [commit({ message: 'Revert "fix thing"\n\nThis reverts commit abcdef1234567890.', ts: IN })],
      },
      1,
    ],
    [
      'a non-revert commit mentioning the PR number',
      { commits: [commit({ message: 'follow-up for #77', ts: IN })] },
      0,
    ],
    ['a new issue with Fixes #<prNumber>', { issues: [repoIssue({ title: 'Fixes #77', createdAt: IN })] }, 1],
    ['a new issue with Closes #<original issue>', { issues: [repoIssue({ title: 'Closes #1', createdAt: IN })] }, 1],
    [
      'a pull request returned by the issues API',
      { issues: [repoIssue({ title: 'Fixes #77', createdAt: IN, isPullRequest: true })] },
      0,
    ],
    ['a bare #77 with no closing keyword', { issues: [repoIssue({ title: 'see #77', createdAt: IN })] }, 0],
    ['a bot comment with a concerning body', { comments: [broke({ isBot: true })] }, 0],
    ['a non-bot comment with no concern keyword', { comments: [prComment({ body: 'nice work, thanks', ts: IN })] }, 0],
    ['a comment on a different PR number', { comments: [broke({ prNumber: 99 })] }, 0],
    ['an identical signal appearing twice', { comments: [broke({ author: 'alice' }), broke({ author: 'alice' })] }, 1],
  ])('flags %s in-window as %i defect(s)', (_n, overrides, count) => {
    expect(defects(detectPostMergeDefects(sources(overrides), [], { now: NOW_CLOSED }))).toHaveLength(count);
  });

  it('flags a non-bot concern comment, carrying actor', () => {
    const result = detectPostMergeDefects(sources({ comments: [broke({ author: 'alice' })] }), [], { now: NOW_CLOSED });
    expect(defects(result)[0]).toMatchObject({ actor: 'alice' });
  });

  it('excludes signals dated outside the window: a late revert, an early issue, and a comment exactly at mergedAt', () => {
    const result = detectPostMergeDefects(
      sources({
        commits: [commit({ message: 'Revert "fix thing" (#77)', ts: '2026-07-21T00:00:00.000Z' })],
        issues: [repoIssue({ title: 'Fixes #77', createdAt: '2026-06-30T00:00:00.000Z' })],
        comments: [broke({ ts: MERGED_AT })],
      }),
      [],
      { now: NOW_CLOSED },
    );
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('defect-window-closed');
  });

  it('drops a signal already present in logEvents', () => {
    const alreadyLogged = [
      event({ issue: '1', type: 'post-merge-defect', msg: 'comment on PR #77 raises a post-merge concern' }),
    ];
    const suppressed = detectPostMergeDefects(sources({ comments: [broke()] }), alreadyLogged, { now: NOW_CLOSED });
    expect(defects(suppressed)).toHaveLength(0);
  });

  it('attributes signals per-run across two merged PRs', () => {
    const result = detectPostMergeDefects(
      sources({
        mergedPrs: [mergedPr({ issue: '1', prNumber: 77 }), mergedPr({ issue: '2', prNumber: 88 })],
        comments: [broke({ prNumber: 77 })],
      }),
      [],
      { now: NOW_CLOSED },
    );
    expect(result.filter((e) => e.type === 'defect-window-closed')).toHaveLength(2);
    expect(defects(result)).toHaveLength(1);
    expect(defects(result)[0]?.issue).toBe('1');
  });

  it('windowDays override changes what counts as in-window', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const input = sources({ comments: [broke({ ts: new Date(Date.parse(MERGED_AT) + 2 * DAY).toISOString() })] });
    const nowFarEnough = new Date(Date.parse(MERGED_AT) + 3 * DAY).toISOString();
    expect(defects(detectPostMergeDefects(input, [], { now: nowFarEnough, windowDays: 1 }))).toHaveLength(0);
    expect(
      defects(detectPostMergeDefects(input, [], { now: NOW_CLOSED, windowDays: DEFAULT_DEFECT_WINDOW_DAYS })),
    ).toHaveLength(1);
  });
});

describe('fetchDefectSources', () => {
  type Endpoint = 'listCommits' | 'listForRepo' | 'listComments';
  function client(
    data: { commits?: unknown[]; issues?: unknown[]; comments?: unknown[] } = {},
  ): DefectSourceClient & { requests: Array<{ endpoint: Endpoint; params: unknown }> } {
    const requests: Array<{ endpoint: Endpoint; params: unknown }> = [];
    return {
      requests,
      rest: {
        repos: {
          listCommits: async (params) => {
            requests.push({ endpoint: 'listCommits', params });
            return { data: data.commits ?? [] };
          },
        },
        issues: {
          listForRepo: async (params) => {
            requests.push({ endpoint: 'listForRepo', params });
            return { data: data.issues ?? [] };
          },
          listComments: async (params) => {
            requests.push({ endpoint: 'listComments', params });
            return { data: data.comments ?? [] };
          },
        },
      },
    };
  }

  it('makes zero API calls when no merged PR has a closed window', async () => {
    const c = client();
    const result = await fetchDefectSources(c, 'o', 'r', [mergedPr({ mergedAt: NOW_OPEN })], { now: NOW_OPEN });

    expect(result).toEqual({ mergedPrs: [mergedPr({ mergedAt: NOW_OPEN })], commits: [], issues: [], comments: [] });
    expect(c.requests).toEqual([]);
  });

  it('fetches commits, issues (with the correct since), and comments only for window-closed PRs', async () => {
    const c = client({
      commits: [{ sha: 'abc', commit: { message: 'msg', author: { date: '2026-07-10T00:00:00.000Z' } } }],
      issues: [{ number: 5, title: 't', body: 'b', created_at: '2026-07-10T00:00:00.000Z', pull_request: undefined }],
      comments: [
        { user: { login: 'alice', type: 'User' }, body: 'hi', created_at: '2026-07-10T00:00:00.000Z' },
        { user: { login: 'renovate[bot]' }, body: 'hi', created_at: '2026-07-10T00:00:00.000Z' },
        { user: { login: 'bot-account', type: 'Bot' }, body: 'hi', created_at: '2026-07-10T00:00:00.000Z' },
      ],
    });

    const merged = [mergedPr({ prNumber: 77, mergedAt: MERGED_AT })];
    const result = await fetchDefectSources(c, 'owner', 'repo', merged, { now: NOW_CLOSED });

    expect(c.requests).toContainEqual({
      endpoint: 'listCommits',
      params: { owner: 'owner', repo: 'repo', per_page: 100, page: 1 },
    });
    expect(c.requests).toContainEqual({
      endpoint: 'listForRepo',
      params: expect.objectContaining({ owner: 'owner', repo: 'repo', since: MERGED_AT, state: 'all' }),
    });
    expect(c.requests).toContainEqual({
      endpoint: 'listComments',
      params: { owner: 'owner', repo: 'repo', issue_number: 77, per_page: 100 },
    });

    expect(result.commits).toEqual([{ sha: 'abc', message: 'msg', ts: '2026-07-10T00:00:00.000Z' }]);
    expect(result.issues).toEqual([
      { number: 5, title: 't', body: 'b', createdAt: '2026-07-10T00:00:00.000Z', isPullRequest: false },
    ]);
    expect(result.comments).toEqual([
      { prNumber: 77, author: 'alice', body: 'hi', ts: '2026-07-10T00:00:00.000Z', isBot: false },
      { prNumber: 77, author: 'renovate[bot]', body: 'hi', ts: '2026-07-10T00:00:00.000Z', isBot: true },
      { prNumber: 77, author: 'bot-account', body: 'hi', ts: '2026-07-10T00:00:00.000Z', isBot: true },
    ]);
  });

  it('stops paging commits and issues after a short page', async () => {
    const c = client({ commits: [{ sha: 'a', commit: { message: '', author: { date: '' } } }] });

    await fetchDefectSources(c, 'o', 'r', [mergedPr({ mergedAt: MERGED_AT })], { now: NOW_CLOSED });

    expect(c.requests.filter((r) => r.endpoint === 'listCommits')).toHaveLength(1);
    expect(c.requests.filter((r) => r.endpoint === 'listForRepo')).toHaveLength(1);
  });
});
