import type { Octokit } from '@octokit/rest';
import { createLogger, workKeyFromIssue } from '@on-par/factory-core';
import {
  createOctokitQueueClient,
  factoryBranchIssue,
  isOwnComment,
  loadPrRunState,
  NEEDS_DESIGN_LABEL,
  PARKED_LABEL,
  readParkState,
  resolveSelfIdentity,
  type SelfIdentity,
} from '@on-par/factory-core/internal';

import { listOpenPulls } from './ci-pending-draft-sweep.js';
import type { NeedsYouRow } from './status-needs-you-contract.js';

const PAGE_SIZE = 100;
const BATCH_SIZE = 10;
const REASON_UNAVAILABLE = 'reason unavailable';
const SILENT = { write: () => true };

function readFailureCode(err: unknown): string {
  const e = err as { status?: unknown; code?: unknown } | null;
  if (typeof e?.status === 'number') return `status ${e.status}`;
  if (typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(e.code)) return `code ${e.code}`;
  return 'code unknown';
}

type ReadFailureLog = (issue: number, what: string, err: unknown) => void;

function logReadFailure(eventsFile: string, repo: string, level: 'debug' | 'warn', msg: string): void {
  try {
    createLogger(eventsFile, { repo }, { out: SILENT })[level]('needs_you_read_failed', msg);
  } catch {}
}

function readFailureLog(eventsFile: string | undefined, repo: string): ReadFailureLog {
  return (issue, what, err) => {
    if (eventsFile === undefined) return;
    logReadFailure(eventsFile, repo, 'debug', `${what} read failed for #${issue} (${readFailureCode(err)})`);
  };
}

export function logNeedsYouUnavailable(eventsFile: string, repo: string, err: unknown): void {
  logReadFailure(eventsFile, repo, 'warn', `Needs you read unavailable (${readFailureCode(err)})`);
}

async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    out.push(...(await Promise.all(items.slice(i, i + BATCH_SIZE).map(fn))));
  }
  return out;
}

async function parkReason(octokit: Octokit, owner: string, repo: string, issue: number, self: SelfIdentity) {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issue,
    per_page: PAGE_SIZE,
  });
  const own = comments.filter((c) => isOwnComment(c.user, self)).map((c) => ({ id: c.id, body: c.body ?? '' }));
  return readParkState(own, workKeyFromIssue(issue))?.reason ?? null;
}

const hasNeedsDesignLabel = (labels: readonly string[]): boolean =>
  labels.some((label) => label.trim().toLowerCase() === NEEDS_DESIGN_LABEL);

async function parkedRow(
  octokit: Octokit,
  owner: string,
  repo: string,
  issue: { number: number; labels: string[] },
  self: SelfIdentity,
  logFailure: ReadFailureLog,
): Promise<NeedsYouRow> {
  const reason = await parkReason(octokit, owner, repo, issue.number, self).catch((err: unknown) => {
    logFailure(issue.number, 'park comment', err);
    return undefined;
  });
  if (reason === undefined) return { issue: issue.number, state: 'parked', reason: REASON_UNAVAILABLE, prNumber: null };
  const held = hasNeedsDesignLabel(issue.labels) && (reason === null || reason === 'held');
  return { issue: issue.number, state: held ? 'held' : 'parked', reason, prNumber: null };
}

export async function readNeedsYou(opts: {
  octokit: Octokit;
  repo: string;
  prefix: string;
  factoryBusy?: ReadonlySet<number>;
  eventsFile?: string;
}): Promise<NeedsYouRow[]> {
  const { octokit, repo, prefix, factoryBusy = new Set<number>() } = opts;
  const logFailure = readFailureLog(opts.eventsFile, repo);
  const [owner, name] = repo.split('/');
  const self = await resolveSelfIdentity(octokit);
  const parked = await createOctokitQueueClient(octokit).listOpenIssuesWithLabels({
    owner,
    repo: name,
    labels: [PARKED_LABEL],
  });
  const rows = await inBatches(parked, (issue) => parkedRow(octokit, owner, name, issue, self, logFailure));
  const seen = new Set(rows.map((r) => r.issue));
  const candidates = (await listOpenPulls(octokit, repo))
    .map((pull) => ({ pull: pull.number, issue: factoryBranchIssue(pull.head.ref, prefix) }))
    .filter(
      (c): c is { pull: number; issue: number } => c.issue !== null && !seen.has(c.issue) && !factoryBusy.has(c.issue),
    );
  const reviews = await inBatches(candidates, async ({ pull, issue }): Promise<NeedsYouRow | null> => {
    const loaded = await loadPrRunState({ octokit, repo, prNumber: pull, key: workKeyFromIssue(issue) }).catch(
      (err: unknown) => {
        logFailure(issue, `PR #${pull} run-state`, err);
        return null;
      },
    );
    if (loaded === null) return { issue, state: 'awaiting-review', reason: REASON_UNAVAILABLE, prNumber: pull };
    return loaded.status === 'found' && loaded.state.status === 'awaiting-review'
      ? { issue, state: 'awaiting-review', reason: `PR #${pull} is waiting for review`, prNumber: pull }
      : null;
  });
  for (const r of reviews) {
    if (r === null || seen.has(r.issue)) continue;
    rows.push(r);
    seen.add(r.issue);
  }
  return rows.sort((a, b) => a.issue - b.issue);
}

export function formatNeedsYouSection(rows: readonly NeedsYouRow[] | null): string[] {
  if (rows === null) return ['  (unavailable)'];
  if (rows.length === 0) return ['  (none)'];
  return rows.map((r) => `  #${r.issue} ${r.state}: ${r.reason ?? '(no park comment)'}`);
}
