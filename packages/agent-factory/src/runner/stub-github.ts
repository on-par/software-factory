import { git } from './git.js';
import type { BranchPusher } from './ports.js';
import type { WorkflowGithubClient } from './github.js';

export const STUB_PR_URL = 'stub://pull-request/1';

export function createStubGithub(): WorkflowGithubClient {
  return {
    fetchIssue: (issue) => Promise.resolve({ issue, title: `Stub issue ${issue}`, body: 'A stub work item.' }),
    openPr: () => Promise.resolve({ number: 1, url: STUB_PR_URL }),
    watchCi: () => Promise.resolve({ verdict: 'pass', summary: 'stub CI passed', detail: '' }),
    enableAutoMerge: () => Promise.resolve(),
  };
}

export const stubPusher: BranchPusher = async (cwd) => ({ ok: true, sha: await git(cwd, ['rev-parse', 'HEAD']) });
