import { isDnsHostName } from '../support/hosts.js';
import type { CiVerdict, OpenPrInput, WorkflowGithub, WorkflowPr } from './ports.js';
import type { WorkflowWork } from './template.js';

export type GithubFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface GithubClientOptions {
  token: string;
  apiUrl?: string;
  fetch?: GithubFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  noChecksGraceMs?: number;
}

export interface WorkflowGithubClient extends WorkflowGithub {
  fetchIssue(issue: number): Promise<WorkflowWork>;
}

interface CheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

const PASSING = new Set(['success', 'neutral', 'skipped']);
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_NO_CHECKS_GRACE_MS = 120_000;

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export class RepoSlugError extends Error {
  constructor(slug: string) {
    super(`--repo must be owner/name: ${JSON.stringify(slug)}`);
    this.name = 'RepoSlugError';
  }
}

export function parseRepoSlug(slug: string): { owner: string; repo: string } {
  const [owner, repo, ...rest] = slug.trim().split('/');
  const valid =
    rest.length === 0 &&
    owner !== undefined &&
    repo !== undefined &&
    OWNER.test(owner) &&
    REPO.test(repo) &&
    repo !== '.' &&
    repo !== '..';
  if (!valid) throw new RepoSlugError(slug);
  return { owner, repo };
}

export function githubApiBase(apiUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new Error(`GitHub API URL is not a URL: ${JSON.stringify(apiUrl)}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isDnsHostName(parsed.hostname)) {
    throw new Error('GitHub API URL must be https://<host> without credentials');
  }
  if (parsed.search || parsed.hash) throw new Error('GitHub API URL must not have a query or a fragment');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function positiveInt(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${what} must be a positive integer`);
  return value;
}

export function repoSlugFromRemote(url: string): string | undefined {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export function ciVerdict(runs: readonly CheckRun[]): CiVerdict | 'pending' | 'none' {
  if (runs.length === 0) return 'none';
  if (runs.some((run) => run.status !== 'completed')) return 'pending';
  const failed = runs.filter((run) => !PASSING.has(run.conclusion ?? ''));
  if (failed.length === 0) return { verdict: 'pass', summary: `CI passed (${runs.length} checks)`, detail: '' };
  return {
    verdict: 'fail',
    summary: `CI failed: ${failed.map((run) => run.name ?? 'check').join(', ')}`,
    detail: failed.map((run) => `- ${run.name ?? 'check'}: ${run.conclusion ?? 'failed'}`).join('\n'),
  };
}

export function createGithubClient(slug: string, options: GithubClientOptions): WorkflowGithubClient {
  const { owner, repo } = parseRepoSlug(slug);
  const api = githubApiBase(options.apiUrl ?? 'https://api.github.com');
  const fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${options.token}`,
    'x-github-api-version': '2022-11-28',
  };

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetchFn(`${api}${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`GitHub ${method} ${path} returned HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return {
    async fetchIssue(issue) {
      const data = await call<{ title: string; body?: string | null }>(
        'GET',
        `${base}/issues/${positiveInt(issue, 'issue')}`,
      );
      return { issue, title: data.title, body: data.body ?? '' };
    },
    async openPr(input: OpenPrInput): Promise<WorkflowPr> {
      const head = encodeURIComponent(`${owner}:${input.branch}`);
      const open = await call<{ number: number; html_url: string }[]>('GET', `${base}/pulls?state=open&head=${head}`);
      const existing = open[0];
      if (existing) return { number: existing.number, url: existing.html_url };
      const created = await call<{ number: number; html_url: string }>('POST', `${base}/pulls`, {
        head: input.branch,
        base: input.base,
        title: input.title,
        body: input.body,
        draft: input.draft,
      });
      return { number: created.number, url: created.html_url };
    },
    async watchCi({ sha, timeoutMs }) {
      if (!COMMIT_SHA.test(sha)) throw new Error('CI watch needs a full commit sha');
      const started = now();
      const grace = options.noChecksGraceMs ?? DEFAULT_NO_CHECKS_GRACE_MS;
      for (;;) {
        const data = await call<{ check_runs: CheckRun[] }>('GET', `${base}/commits/${sha}/check-runs?per_page=100`);
        const verdict = ciVerdict(data.check_runs);
        const elapsed = now() - started;
        if (typeof verdict === 'object') return verdict;
        if (verdict === 'none' && elapsed >= Math.min(grace, timeoutMs)) {
          return { verdict: 'pass', summary: 'no CI checks reported', detail: '' };
        }
        if (elapsed >= timeoutMs) {
          return { verdict: 'fail', summary: 'CI did not finish in time', detail: 'CI checks were still pending.' };
        }
        await sleep(options.pollMs ?? DEFAULT_POLL_MS);
      }
    },
    async enableAutoMerge(pr) {
      const data = await call<{ node_id: string }>('GET', `${base}/pulls/${positiveInt(pr.number, 'pull request')}`);
      const result = await call<{ errors?: { message: string }[] }>('POST', '/graphql', {
        query:
          'mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { clientMutationId } }',
        variables: { id: data.node_id },
      });
      if (result.errors && result.errors.length > 0) throw new Error(result.errors[0].message);
    },
  };
}
