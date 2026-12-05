import type { Octokit } from '@octokit/rest';
import { workKeyFromIssue } from '@on-par/factory-core';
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
import type { StatusJson } from './json-contract.js';

export type NeedsYouRow = NonNullable<StatusJson['needsYou']>[number];

const PAGE_SIZE = 100;
const BATCH = 10;

async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(...(await Promise.all(items.slice(i, i + BATCH).map(fn))));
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

export async function readNeedsYou(opts: { octokit: Octokit; repo: string; prefix: string }): Promise<NeedsYouRow[]> {
  const { octokit, repo, prefix } = opts;
  const [owner, name] = repo.split('/');
  const self = await resolveSelfIdentity(octokit);
  const parked = await createOctokitQueueClient(octokit).listOpenIssuesWithLabels({
    owner,
    repo: name,
    labels: [PARKED_LABEL],
  });
  const rows: NeedsYouRow[] = await inBatches(parked, async (i) => ({
    issue: i.number,
    state: i.labels.includes(NEEDS_DESIGN_LABEL) ? 'held' : 'parked',
    reason: await parkReason(octokit, owner, name, i.number, self),
  }));
  const seen = new Set(rows.map((r) => r.issue));
  const candidates = (await listOpenPulls(octokit, repo))
    .map((pull) => ({ pull: pull.number, issue: factoryBranchIssue(pull.head.ref, prefix) }))
    .filter((c): c is { pull: number; issue: number } => c.issue !== null && !seen.has(c.issue));
  const reviews = await inBatches(candidates, async ({ pull, issue }) => {
    const loaded = await loadPrRunState({ octokit, repo, prNumber: pull, key: workKeyFromIssue(issue) });
    return loaded.status === 'found' && loaded.state.status === 'awaiting-review'
      ? { issue, state: 'awaiting-review' as const, reason: `PR #${pull} is waiting for review` }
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
