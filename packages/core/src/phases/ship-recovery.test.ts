import { workKeyFromIssue } from '../work/work-key.js';
import { describe, expect, it } from 'vitest';

import { shipPhase } from './ship.js';

const headSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

function octokitFixture() {
  const calls: string[] = [];
  const octokit = {
    rest: {
      pulls: {
        list: async () => ({ data: [] }),
        create: async () => {
          calls.push('pulls.create');
          return { data: { number: 123 } };
        },
        get: async () => ({ data: { draft: true, node_id: 'PR_1' } }),
      },
      issues: {
        get: async () => ({ data: { title: 'Recovery test' } }),
      },
      checks: { listForRef: async () => ({ data: { check_runs: [] } }) },
    },
    graphql: async () => ({ markPullRequestReadyForReview: { pullRequest: { isDraft: false } } }),
  };
  return { octokit, calls };
}

function remoteHead(command: string): { stdout: string } | undefined {
  if (command === 'git rev-parse HEAD') return { stdout: `${headSha}\n` };
  const match = /^git ls-remote --heads origin '(.+)'$/.exec(command);
  return match ? { stdout: `${headSha}\trefs/heads/${match[1]}\n` } : undefined;
}

const diffFound = async (): Promise<{ stdout: string }> => {
  throw Object.assign(new Error('diff found'), { code: 1 });
};
const fail = (error: Error) => async (): Promise<{ stdout: string }> => {
  throw error;
};

function makeRunner(options: {
  status?: (count: number) => string;
  probe?: () => Promise<{ stdout: string }>;
  add?: () => Promise<{ stdout: string }>;
  commit?: () => Promise<{ stdout: string }>;
  dirtyUntilCommit?: string;
}) {
  const commands: string[] = [];
  let statusCount = 0;
  let committed = false;
  const status =
    options.dirtyUntilCommit === undefined ? options.status : () => (committed ? '' : options.dirtyUntilCommit!);
  const run = async (command: string) => {
    commands.push(command);
    const remote = remoteHead(command);
    if (remote) return remote;
    if (command === 'git status --porcelain') return { stdout: status?.(++statusCount) ?? '' };
    if (command === 'git rev-list --count origin/main..HEAD') return { stdout: '1\n' };
    if (command === 'git diff --quiet origin/main..HEAD') throw new Error('trees differ');
    if (command === 'git diff --cached --quiet') return options.probe ? options.probe() : { stdout: '' };
    if (command === 'git add -A') return options.add ? options.add() : { stdout: '' };
    if (command.startsWith('git commit')) {
      if (options.commit) return options.commit();
      committed = true;
      return { stdout: '' };
    }
    if (command === 'git diff --stat origin/main...HEAD') return { stdout: ' ship.ts | 1 +\n' };
    return { stdout: '' };
  };
  return { run, commands };
}

async function ship(
  octokit: ReturnType<typeof octokitFixture>['octokit'],
  run: ReturnType<typeof makeRunner>['run'],
  logs: Array<[string, string]> = [],
) {
  return shipPhase({
    issue: workKeyFromIssue(23),
    repo: 'on-par/software-factory',
    worktree: '/repo-factory-23',
    branch: 'ship-it/23-self-heal',
    octokit: octokit as never,
    watchCI: false,
    log: (type, message) => logs.push([type, message]),
    run,
  });
}

async function shipParks(options: Parameters<typeof makeRunner>[0]) {
  const { octokit, calls } = octokitFixture();
  const { run, commands } = makeRunner(options);
  const result = await ship(octokit, run);
  expect(result.ok).toBe(false);
  expect(commands.some((command) => /^git (commit|push)/.test(command))).toBe(false);
  expect(calls).not.toContain('pulls.create');
  return { result, commands };
}

describe('SHIP leftover-output recovery', () => {
  it('commits leftover output for a brief run without a made-up issue reference', async () => {
    const { octokit } = octokitFixture();
    const { run, commands } = makeRunner({
      dirtyUntilCommit: ' M packages/core/src/phases/ship.ts\n',
      probe: diffFound,
    });
    await shipPhase({
      issue: workKeyFromIssue(9000123),
      repo: 'on-par/software-factory',
      worktree: '/repo-factory-9000123',
      branch: 'factory/9000123-brief',
      octokit: octokit as never,
      watchCI: false,
      log: () => {},
      run,
      work: { id: 'local-brief:b.md#0123456789ab', kind: 'local-brief', title: 'ARA-3: Tidy logs' },
    });
    expect(commands.find((command) => command.startsWith('git commit -m'))).toBe(
      "git commit -m 'chore(ship): commit build output left after check'",
    );
  });

  it('commits modified and untracked build output after a green check and proceeds to the PR', async () => {
    const { octokit, calls } = octokitFixture();
    const logs: Array<[string, string]> = [];
    const { run, commands } = makeRunner({
      dirtyUntilCommit: ' M packages/core/src/phases/ship.ts\n?? new.test.ts\n',
      probe: diffFound,
    });
    const result = await ship(octokit, run, logs);
    const addIndex = commands.indexOf('git add -A');
    const probeIndex = commands.indexOf('git diff --cached --quiet');
    const commitIndex = commands.findIndex((command) => command.startsWith('git commit -m'));
    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(addIndex).toBeLessThan(probeIndex);
    expect(probeIndex).toBeLessThan(commitIndex);
    expect(commands[commitIndex]).toBe("git commit -m 'chore(ship): commit build output left after check (#23)'");
    expect(calls).toContain('pulls.create');
    expect(logs).toContainEqual(['ship', 'committed 2 uncommitted path(s) left after check on ship-it/23-self-heal']);
  });

  it('parks without staging when the worktree has unmerged entries', async () => {
    const { result, commands } = await shipParks({
      status: () => 'UU packages/core/src/phases/ship.ts\nM  packages/core/src/other.ts\n',
    });
    expect(result).toEqual({ ok: false, reason: 'worktree has merge conflicts in packages/core/src/phases/ship.ts' });
    expect(commands.some((command) => command.startsWith('git add'))).toBe(false);
  });

  it.each([
    ['stderr', { stderr: 'fatal: cannot commit\n' }, 'fatal: cannot commit'],
    ['stdout when stderr is empty', { stdout: 'nothing added to commit\n', stderr: '' }, 'nothing added to commit'],
  ])('reports commit %s and parks without pushing', async (_label, output, expected) => {
    const { octokit, calls } = octokitFixture();
    const { run, commands } = makeRunner({
      status: () => '?? scratch.txt\n',
      probe: diffFound,
      commit: fail(Object.assign(new Error('command failed'), output)),
    });
    const result = await ship(octokit, run);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^could not commit leftover build output:/);
    expect(result.reason).toContain(expected);
    expect(result.reason).not.toContain('command failed');
    expect(commands.some((command) => command.startsWith('git push'))).toBe(false);
    expect(calls).not.toContain('pulls.create');
  });

  it.each([
    ['128', Object.assign(new Error('probe failed'), { code: 128 })],
    ['missing', new Error('probe failed')],
    ['string', Object.assign(new Error('probe failed'), { code: '1' })],
  ])('fails closed when staged diff probe has %s code', async (_label, error) => {
    await shipParks({ status: () => ' M file.ts\n', probe: fail(error) });
  });

  it('preserves the worktree when staging fails', async () => {
    const { result, commands } = await shipParks({
      status: () => ' M file.ts\n',
      add: fail(Object.assign(new Error('index locked'), { stderr: 'fatal: index.lock exists' })),
    });
    expect(result.reason).toContain('fatal: index.lock exists');
    expect(commands).not.toContain('git diff --cached --quiet');
  });

  it('preserves a dirty worktree after a successful empty-stage skip', async () => {
    const { result } = await shipParks({ status: () => ' M remains.ts\n' });
    expect(result).toEqual({ ok: false, reason: 'worktree still dirty after committing leftover build output' });
  });

  it('logs exactly five paths without a suffix at the boundary', async () => {
    const { octokit } = octokitFixture();
    const logs: Array<[string, string]> = [];
    const { run } = makeRunner({ status: () => ' M a\n M b\n M c\n M d\n M e\n' });
    await ship(octokit, run, logs);
    expect(logs.some(([, message]) => message.includes('a, b, c, d, e') && !message.includes('more'))).toBe(true);
  });
});
