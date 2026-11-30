import { workKeyFromIssue } from '../work/work-key.js';
import { describe, expect, it } from 'vitest';

import { shipPhase } from './ship.js';
import { checkRemoteIsAncestor, pushAndVerifyRemoteHead } from './ship-git.js';

const allSuccess = [{ status: 'completed', conclusion: 'success' }];

function createWatchOctokit(sequence: any[][]) {
  const octokit = {
    graphql: async (_query: string, _vars: any) => ({
      markPullRequestReadyForReview: { pullRequest: { isDraft: false } },
    }),
    rest: {
      pulls: {
        list: async (_args: any) => ({ data: [{ number: 123 }] }),
        get: async (_args: any) => ({ data: { draft: true, node_id: 'PR_1' } }),
      },
      issues: {
        get: async (_args: any) => ({ data: { title: 'Push rework to the open PR' } }),
        createComment: async (_args: any) => ({ data: { id: 1 } }),
      },
      checks: {
        listForRef: async (_args: any) => ({ data: { check_runs: sequence[0] } }),
      },
    },
  };
  return { octokit };
}

describe('shipPhase existing PR push (#1813)', () => {
  const BRANCH = 'ship-it/1813-rework';
  const LOCAL = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const STALE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const PUSH = `git push -u origin '${BRANCH}'`;

  async function ship(opts: { remoteBefore: string; remoteAfterPush: string; pushError?: unknown }) {
    const { octokit } = createWatchOctokit([allSuccess]);
    const events: string[] = [];
    const commands: string[] = [];
    const wrap = <T extends (...a: any[]) => any>(name: string, fn: T) =>
      ((...a: any[]) => {
        events.push(name);
        return fn(...a);
      }) as T;
    octokit.graphql = wrap('graphql', octokit.graphql);
    octokit.rest.issues.createComment = wrap('issues.createComment', octokit.rest.issues.createComment);
    let pushed = false;
    const run = async (command: string) => {
      commands.push(command);
      events.push(command);
      if (command === PUSH) {
        if (opts.pushError) throw opts.pushError;
        pushed = true;
        return { stdout: '' };
      }
      if (command === 'git rev-parse HEAD') return { stdout: `${LOCAL}\n` };
      if (command === `git ls-remote --heads origin '${BRANCH}'`) {
        return { stdout: `${pushed ? opts.remoteAfterPush : opts.remoteBefore}\trefs/heads/${BRANCH}\n` };
      }
      return { stdout: '' };
    };
    const logs: Array<[string, string]> = [];
    const result = await shipPhase({
      issue: workKeyFromIssue(1813),
      repo: 'on-par/software-factory',
      worktree: '/repo-factory-1813',
      branch: BRANCH,
      octokit: octokit as any,
      watchCI: false,
      log: (type, msg) => logs.push([type, msg]),
      run,
      evidenceComment: true,
    });
    return { result, events, commands, logs };
  }

  it('pushes local rework commits to the open PR before evidence and ready', async () => {
    const { result, events, commands, logs } = await ship({ remoteBefore: STALE, remoteAfterPush: LOCAL });

    expect(result.ok).toBe(true);
    expect(commands.filter((c) => c === PUSH)).toHaveLength(1);
    const push = events.indexOf(PUSH);
    expect(events.indexOf('issues.createComment')).toBeGreaterThan(push);
    expect(events.indexOf('graphql')).toBeGreaterThan(push);
    expect(logs).toContainEqual(['ship', `remote head ${LOCAL} matches local HEAD ${LOCAL} for ${BRANCH}`]);
    expect(logs.some(([type]) => type === 'ready')).toBe(true);
  });

  it('does not push and logs the match when the open PR is already in sync', async () => {
    const { result, commands, logs } = await ship({ remoteBefore: LOCAL, remoteAfterPush: LOCAL });

    expect(result.ok).toBe(true);
    expect(commands.some((c) => c.startsWith('git push'))).toBe(false);
    expect(logs.some(([type, msg]) => type === 'ship' && /remote head a+ matches local HEAD a+/.test(msg))).toBe(true);
    expect(logs.some(([type]) => type === 'ready')).toBe(true);
  });

  it.each([
    [
      'the push to the open PR is rejected',
      Object.assign(new Error('push failed'), { stderr: '! [rejected] HEAD -> x (non-fast-forward)' }),
      ['non-fast-forward'],
    ],
    ['the remote head still differs after pushing to the open PR', undefined, [STALE, LOCAL]],
  ])('fails closed before evidence when %s', async (_label, pushError, reasons) => {
    const { result, events, logs } = await ship({ remoteBefore: STALE, remoteAfterPush: STALE, pushError });
    expect(result.ok).toBe(false);
    expect(result.prNumber).toBe(123);
    for (const reason of reasons) expect(result.reason).toContain(reason);
    expect(events).not.toContain('issues.createComment');
    expect(events).not.toContain('graphql');
    expect(logs.some(([type]) => type === 'ready')).toBe(false);
  });
});

describe('pushAndVerifyRemoteHead (#1813)', () => {
  const SHA = 'c'.repeat(40);
  const OTHER = 'd'.repeat(40);
  const makeRun = (opts: { push?: Error; remote?: string; head?: string | Error }) => async (command: string) => {
    if (command.startsWith('git push')) {
      if (opts.push) throw opts.push;
      return { stdout: '' };
    }
    if (command === 'git rev-parse HEAD') {
      if (opts.head instanceof Error) throw opts.head;
      return { stdout: `${opts.head ?? SHA}\n` };
    }
    return { stdout: opts.remote === undefined ? '' : `${opts.remote}\trefs/heads/b\n` };
  };

  it.each([
    ['pushed when the remote head matches', { remote: SHA }, { status: 'pushed', localSha: SHA, remoteSha: SHA }],
    [
      'push-failed with the classified kind',
      { push: Object.assign(new Error('x'), { stderr: '! [rejected] (non-fast-forward)' }) },
      { status: 'push-failed', kind: 'non-fast-forward' },
    ],
    [
      'mismatch when the remote head differs',
      { remote: OTHER },
      { status: 'mismatch', localSha: SHA, remoteSha: OTHER },
    ],
    ['unreadable when the remote ref is missing', {}, { status: 'unreadable', localSha: SHA }],
    ['unreadable when HEAD cannot be read', { head: new Error('boom') }, { status: 'unreadable' }],
  ])('reports %s', async (_label, opts, expected) => {
    expect(await pushAndVerifyRemoteHead(makeRun(opts), '/w', 'b', 'git push')).toMatchObject(expected);
  });
});

describe('checkRemoteIsAncestor (#1815)', () => {
  const check = (err?: unknown) =>
    checkRemoteIsAncestor(
      async () => {
        if (err) throw err;
        return { stdout: '' };
      },
      '/w',
      'b'.repeat(40),
      'a'.repeat(40),
    );

  it.each([
    ['ancestor when merge-base resolves', undefined, { status: 'ancestor' }],
    ['diverged on exit code 1', Object.assign(new Error('Command failed'), { code: 1 }), { status: 'diverged' }],
    [
      'diverged when the remote object is missing locally',
      Object.assign(new Error('Command failed'), { code: 128, stderr: 'fatal: Not a valid commit name x' }),
      { status: 'diverged' },
    ],
    [
      'unreadable for any other failure',
      new Error('boom'),
      { status: 'unreadable', detail: expect.stringContaining('boom') },
    ],
    ['unreadable for a non-error throw', 'weird', { status: 'unreadable', detail: expect.any(String) }],
  ])('reports %s', async (_label, err, expected) => {
    expect(await check(err)).toEqual(expected);
  });
});
