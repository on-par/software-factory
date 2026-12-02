import { existsSync, readFileSync } from 'node:fs';

import { redactSecretValues } from '../support/redact.js';
import { commitAll, commitsAhead, git, gitNetwork } from './git.js';
import type { BranchPusher, WorkflowGithub, WorkflowPr } from './ports.js';
import type { WorkflowWork } from './template.js';

const SPEC_BODY_MAX_CHARS = 20_000;
export const defaultBranchPusher: BranchPusher = async (cwd, branch) => {
  try {
    await gitNetwork(cwd, ['push', '-u', 'origin', `HEAD:refs/heads/${branch}`]);
    const local = await git(cwd, ['rev-parse', 'HEAD']);
    const remote = (await gitNetwork(cwd, ['ls-remote', 'origin', `refs/heads/${branch}`])).split(/\s/)[0] ?? '';
    if (remote !== local)
      return { ok: false, reason: `the remote head of ${branch} is ${remote || 'missing'}, not ${local}` };
    return { ok: true, sha: local };
  } catch (err) {
    return { ok: false, reason: `git push failed: ${(err as Error).message}` };
  }
};

export function prTitle(work: WorkflowWork): string {
  return redactSecretValues(work.issue === undefined ? work.title : `${work.title} (#${work.issue})`);
}

export function prBody(input: {
  work: WorkflowWork;
  specFile: string;
  workflowId: string;
  workflowSha: string;
}): string {
  const lead = input.work.issue === undefined ? `Brief: ${input.work.title}` : `Closes #${input.work.issue}.`;
  const spec = existsSync(input.specFile) ? readFileSync(input.specFile, 'utf8').trim() : '';
  const specSection =
    spec.length === 0
      ? ''
      : `\n\n## Spec\n\n${spec.length > SPEC_BODY_MAX_CHARS ? `${spec.slice(0, SPEC_BODY_MAX_CHARS)}\n\n(truncated)` : spec}`;
  const footer = `Opened by the factory workflow runner: workflow \`${input.workflowId}\` (sha256 ${input.workflowSha.slice(0, 12)}).`;
  return redactSecretValues(`${lead}${specSection}\n\n---\n\n${footer}\n`);
}

export interface ShipInput {
  repoDir: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  work: WorkflowWork;
  specFile: string;
  workflowId: string;
  workflowSha: string;
  draft: boolean;
  merge: 'none' | 'auto';
  github?: WorkflowGithub;
  push: BranchPusher;
  existingPr?: WorkflowPr;
  log: (level: 'info' | 'warn', message: string) => void;
}

export type ShipOutcome = { ok: true; pr: WorkflowPr } | { ok: false; kind: 'no-diff' | 'ship'; reason: string };

export async function shipBranch(input: ShipInput): Promise<ShipOutcome> {
  const title = prTitle(input.work);
  if (await commitAll(input.repoDir, title)) input.log('info', 'committed the remaining working changes');
  if ((await commitsAhead(input.repoDir, input.baseSha)) === 0) {
    return { ok: false, kind: 'no-diff', reason: 'the branch has no commits ahead of its base' };
  }
  if (input.github === undefined) {
    return { ok: false, kind: 'ship', reason: 'no GitHub access to open a pull request (set GH_TOKEN)' };
  }
  const pushed = await input.push(input.repoDir, input.branch);
  if (!pushed.ok) return { ok: false, kind: 'ship', reason: pushed.reason };
  let pr = input.existingPr;
  if (pr === undefined) {
    try {
      pr = await input.github.openPr({
        branch: input.branch,
        base: input.baseBranch,
        title,
        body: prBody(input),
        draft: input.draft,
      });
    } catch (err) {
      return { ok: false, kind: 'ship', reason: `could not open the pull request: ${(err as Error).message}` };
    }
  }
  if (input.merge === 'auto') {
    try {
      await input.github.enableAutoMerge(pr);
    } catch (err) {
      input.log('warn', `could not enable auto-merge: ${(err as Error).message}`);
    }
  }
  return { ok: true, pr };
}
