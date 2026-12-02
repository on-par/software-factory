import { describe, expect, it } from 'vitest';

import { ciVerdict, createGithubClient, type GithubFetch, parseRepoSlug, repoSlugFromRemote } from './github.js';

interface Recorded {
  method: string;
  url: string;
  body?: unknown;
  auth?: string;
}

function fakeApi(routes: Record<string, (body: unknown) => unknown>): { fetch: GithubFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: GithubFetch = (url, init) => {
    const method = init.method ?? 'GET';
    const path = url.replace('https://api.example.test', '');
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const headers = init.headers as Record<string, string>;
    calls.push({ method, url: path, body, auth: headers.authorization });
    const route = routes[`${method} ${path}`];
    if (route === undefined) return Promise.resolve(new Response('missing', { status: 404 }));
    return Promise.resolve(Response.json(route(body)));
  };
  return { fetch, calls };
}

const base = '/repos/acme/w';
const SHA = 'a1b2c3d4'.repeat(5);

function client(routes: Record<string, (body: unknown) => unknown>, extra: { now?: () => number } = {}) {
  const api = fakeApi(routes);
  const github = createGithubClient('acme/w', {
    token: 'tkn',
    apiUrl: 'https://api.example.test/',
    fetch: api.fetch,
    sleep: () => Promise.resolve(),
    pollMs: 1,
    noChecksGraceMs: 50,
    ...extra,
  });
  return { github, calls: api.calls };
}

describe('createGithubClient', () => {
  it('fetches an issue as work and sends the bearer token', async () => {
    const { github, calls } = client({ [`GET ${base}/issues/4`]: () => ({ title: 'T', body: null }) });
    expect(await github.fetchIssue(4)).toEqual({ issue: 4, title: 'T', body: '' });
    expect(calls[0].auth).toBe('Bearer tkn');
  });

  it('reuses an open pull request for the branch and creates a draft one otherwise', async () => {
    const input = { branch: 'b', base: 'main', title: 't', body: 'x', draft: true };
    const found = client({
      [`GET ${base}/pulls?state=open&head=acme%3Ab`]: () => [{ number: 5, html_url: 'https://example.test/5' }],
    });
    expect(await found.github.openPr(input)).toEqual({ number: 5, url: 'https://example.test/5' });
    const created = client({
      [`GET ${base}/pulls?state=open&head=acme%3Ab`]: () => [],
      [`POST ${base}/pulls`]: (body) => ({
        number: 6,
        html_url: `https://example.test/6?draft=${String((body as { draft: boolean }).draft)}`,
      }),
    });
    expect(await created.github.openPr(input)).toEqual({ number: 6, url: 'https://example.test/6?draft=true' });
  });

  it('polls CI until the checks finish and reports the failed ones', async () => {
    let round = 0;
    const { github } = client({
      [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => {
        round += 1;
        return round === 1
          ? { check_runs: [{ name: 'ci', status: 'in_progress', conclusion: null }] }
          : {
              check_runs: [
                { name: 'ci', status: 'completed', conclusion: 'failure' },
                { name: 'lint', status: 'completed', conclusion: 'success' },
              ],
            };
      },
    });
    expect(await github.watchCi({ sha: SHA, timeoutMs: 60_000 })).toEqual({
      verdict: 'fail',
      summary: 'CI failed: ci',
      detail: '- ci: failure',
    });
  });

  it('passes when no checks appear within the grace period and fails when checks stay pending', async () => {
    let clock = 0;
    const now = () => {
      clock += 30;
      return clock;
    };
    const none = client(
      { [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => ({ check_runs: [] }) },
      { now },
    );
    expect((await none.github.watchCi({ sha: SHA, timeoutMs: 60_000 })).summary).toBe('no CI checks reported');
    const pending = client(
      {
        [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => ({
          check_runs: [{ name: 'ci', status: 'queued', conclusion: null }],
        }),
      },
      { now },
    );
    expect(await pending.github.watchCi({ sha: SHA, timeoutMs: 100 })).toMatchObject({ verdict: 'fail' });
  });

  it('pages through check runs and counts commit statuses', async () => {
    const passing = Array.from({ length: 100 }, (_, i) => ({
      name: `c${i}`,
      status: 'completed',
      conclusion: 'success',
    }));
    const { github, calls } = client({
      [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => ({ total_count: 101, check_runs: passing }),
      [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=2`]: () => ({
        total_count: 101,
        check_runs: [{ name: 'late', status: 'completed', conclusion: 'failure' }],
      }),
      [`GET ${base}/commits/${SHA}/status?per_page=100`]: () => ({ statuses: [{ context: 'legacy', state: 'error' }] }),
    });
    expect(await github.watchCi({ sha: SHA, timeoutMs: 60_000 })).toMatchObject({
      verdict: 'fail',
      summary: 'CI failed: late, legacy',
    });
    expect(calls.filter((c) => c.url.includes('check-runs'))).toHaveLength(2);
  });

  it('keeps waiting while a required check has not registered, then fails naming it', async () => {
    let t = 0;
    const now = () => (t += 40);
    const lintOnly = { check_runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }] };
    const never = client(
      {
        [`GET ${base}/rules/branches/release/v2`]: () => [
          { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }] } },
          { type: 'deletion' },
        ],
        [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => lintOnly,
      },
      { now },
    );
    expect(await never.github.watchCi({ sha: SHA, timeoutMs: 200, base: 'release/v2' })).toMatchObject({
      verdict: 'fail',
      summary: 'required checks never reported: build',
    });
    let polls = 0;
    const arrives = client({
      [`GET ${base}/branches/main/protection/required_status_checks`]: () => ({ contexts: ['legacy'], checks: [] }),
      [`GET ${base}/commits/${SHA}/check-runs?per_page=100&page=1`]: () => ({ check_runs: [] }),
      [`GET ${base}/commits/${SHA}/status?per_page=100`]: () => {
        polls += 1;
        return { statuses: polls < 3 ? [] : [{ context: 'legacy', state: 'success' }] };
      },
    });
    expect(await arrives.github.watchCi({ sha: SHA, timeoutMs: 60_000, base: 'main' })).toMatchObject({
      verdict: 'pass',
    });
    expect(polls).toBe(3);
  });

  it('enables auto-merge through GraphQL and surfaces GraphQL errors', async () => {
    const ok = client({
      [`GET ${base}/pulls/7`]: () => ({ node_id: 'PR_7' }),
      'POST /graphql': () => ({ data: {} }),
    });
    await ok.github.enableAutoMerge({ number: 7, url: 'u' });
    expect(ok.calls.at(-1)?.body).toMatchObject({ variables: { id: 'PR_7' } });
    const refused = client({
      [`GET ${base}/pulls/7`]: () => ({ node_id: 'PR_7' }),
      'POST /graphql': () => ({ errors: [{ message: 'auto-merge is not allowed' }] }),
    });
    await expect(refused.github.enableAutoMerge({ number: 7, url: 'u' })).rejects.toThrow(/not allowed/);
  });

  it('refuses a slug, API URL, sha or number that could redirect the request, before anything is sent', async () => {
    const api = fakeApi({});
    const make = (slug: string, apiUrl = 'https://api.example.test') =>
      createGithubClient(slug, { token: 't', apiUrl, fetch: api.fetch });
    for (const slug of ['../evil', 'acme/..', 'acme/.', 'acme/w/extra', '-acme/w', 'acme/w?x=1', 'ac me/w', 'acme/']) {
      expect(() => make(slug)).toThrow(/owner\/name/);
    }
    for (const apiUrl of [
      'http://api.example.test',
      'https://user:pw@api.example.test',
      'https://api.example.test/?q=1',
      'https://api.example.test/#x',
      'https://exa_mple.test',
      'not a url',
    ]) {
      expect(() => make('acme/w', apiUrl)).toThrow(/GitHub API URL/);
    }
    const github = make('acme/w');
    await expect(github.watchCi({ sha: '../../../user', timeoutMs: 1 })).rejects.toThrow(/full commit sha/);
    await expect(github.fetchIssue(-1)).rejects.toThrow(/positive integer/);
    await expect(github.enableAutoMerge({ number: 1.5, url: 'u' })).rejects.toThrow(/positive integer/);
    expect(api.calls).toEqual([]);
    expect(make('acme/w.js', 'https://ghe.example.test/api/v3/')).toBeDefined();
  });

  it('throws on an HTTP error', async () => {
    const { github } = client({});
    await expect(github.fetchIssue(1)).rejects.toThrow(/HTTP 404/);
  });
});

describe('github helpers', () => {
  it('parses slugs and remotes', () => {
    expect(parseRepoSlug('acme/w')).toEqual({ owner: 'acme', repo: 'w' });
    expect(() => parseRepoSlug('nope')).toThrow(/owner\/name/);
    expect(repoSlugFromRemote('git@github.com:acme/w.git')).toBe('acme/w');
    expect(repoSlugFromRemote('https://github.com/acme/w')).toBe('acme/w');
    expect(repoSlugFromRemote('/tmp/remote.git')).toBeUndefined();
  });

  it('classifies check runs', () => {
    expect(ciVerdict([])).toBe('none');
    expect(ciVerdict([{ status: 'queued' }])).toBe('pending');
    expect(ciVerdict([{ status: 'completed', conclusion: 'skipped' }])).toMatchObject({ verdict: 'pass' });
  });
});
