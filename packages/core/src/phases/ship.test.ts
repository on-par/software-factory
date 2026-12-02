import { workKeyFromIssue } from '../work/work-key.js';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { LaneLifecycleEventSchema } from '@on-par/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLifecycleBus } from '../bus/index.js';
import { createTempDirs } from '../harness/temp-dir.js';
import { fakeOctokit } from '../test-support/index.js';
import { recorder } from '../test-support/recording-fakes.test.js';
import { findMergedPR, findOpenPR, shipPhase } from './ship.js';
import type { ShipPhaseOptions } from './ship-options.js';

const tmp = createTempDirs();
afterEach(() => tmp.cleanup());

interface ShipOctokitOptions {
  prDraft?: boolean;
  prList?: unknown[];
  checks?: any[][];
}

function shipOctokit({ prDraft = true, prList = [], checks = [[]] }: ShipOctokitOptions = {}) {
  const { listForRef, callCount } = scriptChecks(checks);
  const { octokit, calls: recorded } = fakeOctokit({
    graphql: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
    'pulls.list': { data: prList },
    'pulls.create': { data: { number: 123 } },
    'pulls.get': { data: { draft: prDraft, node_id: 'PR_1' } },
    'issues.get': { data: { title: 'Self-heal committed work' } },
    'issues.createComment': { data: { id: 1 } },
    'checks.listForRef': listForRef,
  });
  const calls: any[] = recorded;
  return { octokit, calls, callCount };
}

type ShipOcto = ReturnType<typeof shipOctokit>;

function scriptChecks(sequence: any[][]) {
  let i = 0;
  const listForRef = async (_args: any) => {
    const runs = sequence[Math.min(i, sequence.length - 1)];
    i++;
    return { data: { check_runs: runs } };
  };
  return { listForRef, callCount: () => i };
}

function stubList(octo: ShipOcto, respond: (args: any, n: number) => unknown) {
  let n = 0;
  octo.octokit.rest.pulls.list = (async (args: any) => {
    octo.calls.push(['pulls.list', args]);
    n++;
    return respond(args, n);
  }) as any;
  return octo;
}

const pending = [{ status: 'in_progress', conclusion: null }];
const allSuccess = [{ status: 'completed', conclusion: 'success' }];
const oneFailure = [
  { status: 'completed', conclusion: 'success' },
  { status: 'completed', conclusion: 'failure' },
];

const STUB_HEAD_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const BRANCH = 'ship-it/23-self-heal';
const LS_REMOTE = `git ls-remote --heads origin '${BRANCH}'`;
const PR_CREATE = ['pulls.create', expect.anything()];
const at = (sha: string) => ({ stdout: `${sha}\trefs/heads/${BRANCH}\n` });

function remoteHeadStub(command: string, remoteSha = STUB_HEAD_SHA): { stdout: string } | undefined {
  if (command === 'git rev-parse HEAD') return { stdout: `${STUB_HEAD_SHA}\n` };
  const match = /^git ls-remote --heads origin '(.+)'$/.exec(command);
  if (match) return { stdout: `${remoteSha}\trefs/heads/${match[1]}\n` };
  return undefined;
}

const bareRun = async (c: string) => remoteHeadStub(c) ?? { stdout: '' };

interface GitScript {
  ahead?: string;
  landed?: boolean;
  status?: () => string;
  extra?: (command: string) => { stdout: string } | undefined;
}

function gitRun({ ahead = '1', landed = false, status = () => '', extra }: GitScript = {}) {
  const commands: string[] = [];
  const run = async (command: string) => {
    commands.push(command);
    const handled = extra?.(command) ?? remoteHeadStub(command);
    if (handled) return handled;
    if (command === 'git status --porcelain') return { stdout: status() };
    if (command === 'git rev-list --count origin/main..HEAD') return { stdout: `${ahead}\n` };
    if (command === 'git diff --quiet origin/main..HEAD') {
      if (landed) return { stdout: '' };
      throw new Error('trees differ');
    }
    if (command === 'git diff --stat origin/main...HEAD') return { stdout: ' ship.ts | 12 ++++++++++++\n' };
    return { stdout: '' };
  };
  return { run, commands };
}

type ShipOverrides = Partial<ShipPhaseOptions> & { git?: GitScript; octo?: ShipOcto };

async function runShip({ git, octo = shipOctokit(), ...overrides }: ShipOverrides = {}) {
  const logs: Array<[string, string]> = [];
  const script = gitRun(git);
  const result = await shipPhase({
    issue: workKeyFromIssue(23),
    repo: 'on-par/software-factory',
    worktree: '/repo-factory-23',
    branch: BRANCH,
    octokit: octo.octokit as any,
    watchCI: false,
    log: (type, msg) => logs.push([type, msg]),
    run: script.run,
    ...overrides,
  });
  const types = logs.map(([type]) => type);
  return { result, logs, types, calls: octo.calls, commands: script.commands, octo };
}

async function runShipWithTimers(overrides: ShipOverrides) {
  vi.useFakeTimers();
  try {
    const promise = runShip({ watchCI: true, run: bareRun, ...overrides });
    await vi.runAllTimersAsync();
    return await promise;
  } finally {
    vi.useRealTimers();
  }
}

const createBody = (calls: any[]) => String(calls.find(([name]) => name === 'pulls.create')?.[1].body);

describe('shipPhase self-healing', () => {
  it('pushes and opens a house-format PR when committed work is clean and ahead, with no approval gate', async () => {
    const { result, calls, commands, logs, types } = await runShip();

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(commands).toEqual([
      'git fetch origin main',
      'git status --porcelain',
      'git rev-list --count origin/main..HEAD',
      'git diff --quiet origin/main..HEAD',
      `git push -u origin '${BRANCH}'`,
      'git rev-parse HEAD',
      LS_REMOTE,
      'git diff --numstat origin/main...HEAD',
    ]);
    expect(calls).toContainEqual([
      'pulls.create',
      expect.objectContaining({
        owner: 'on-par',
        repo: 'software-factory',
        head: BRANCH,
        base: 'main',
        title: 'Self-heal committed work (#23)',
        body: expect.stringContaining('Closes #23'),
      }),
    ]);
    const body = createBody(calls);
    expect(body).toContain('## Summary\nImplements #23.\n');
    expect(body).not.toContain('PLAN → BUILD → CHECK → SHIP');
    expect(body).not.toMatch(/changed files/i);
    expect(body).not.toContain('ship.ts |');
    expect(calls).toContainEqual(['pulls.get', { owner: 'on-par', repo: 'software-factory', pull_number: 123 }]);
    expect(calls).toContainEqual(['graphql', expect.stringContaining('markPullRequestReadyForReview'), { id: 'PR_1' }]);
    expect(logs).toContainEqual(['pr_opened', `opened PR #123 for committed work on ${BRANCH} (base main)`]);
    expect(logs).toContainEqual([
      'ship',
      `remote head ${STUB_HEAD_SHA} matches local HEAD ${STUB_HEAD_SHA} for ${BRANCH}`,
    ]);
    expect(types).not.toContain('recovered');
    expect(types.some((t) => t === 'approval_requested' || t === 'approval_granted')).toBe(false);
    expect(calls).not.toContainEqual(['issues.createComment', expect.anything()]);
  });

  it.each([
    [{ index: 2, count: 3 }, true],
    [{ index: 3, count: 3 }, false],
  ])('titles and words the PR for slice %j (ADR-0147)', async (slice, partOf) => {
    const { calls } = await runShip({ branch: 'ship-it/23-s2-self-heal', slice });

    const create = calls.find((c) => c[0] === 'pulls.create')![1] as { title: string; body: string };
    expect(create.title).toBe(`Self-heal committed work — slice ${slice.index}/${slice.count} (#23)`);
    expect(create.body).toContain(`Implements slice ${slice.index}/${slice.count} of #23.`);
    expect(create.body).not.toContain('PLAN → BUILD → CHECK → SHIP');
    if (partOf) {
      expect(create.body).toContain('Part of #23');
      expect(create.body).not.toMatch(/Closes/);
    } else {
      expect(create.body).toContain('Closes #23');
    }
  });

  it('does not mark a pull request ready when it is not a draft', async () => {
    const { result, calls } = await runShip({ octo: shipOctokit({ prDraft: false }) });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(calls).toContainEqual(['pulls.get', { owner: 'on-par', repo: 'software-factory', pull_number: 123 }]);
    expect(calls.some((call) => call[0] === 'graphql')).toBe(false);
  });

  it('does not park when leftover dirt stages to nothing after a green check (#3212)', async () => {
    let statusCount = 0;
    const { result, calls, commands, logs } = await runShip({
      checkSummary: { passes: 1, failures: 0, skips: 0, total: 1, results: [] },
      git: {
        status: () => (++statusCount === 1 ? ' M packages/x.ts\n' : ''),
        extra: (command) => {
          if (command.startsWith('git commit')) {
            throw Object.assign(new Error('command failed'), {
              stdout: 'nothing to commit, working tree clean\n',
              stderr: '',
            });
          }
          return undefined;
        },
      },
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(commands.some((command) => command.startsWith('git commit'))).toBe(false);
    expect(commands.indexOf('git add -A')).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf('git add -A')).toBeLessThan(commands.indexOf('git diff --cached --quiet'));
    expect(commands).toContain(`git push -u origin '${BRANCH}'`);
    expect(calls).toContainEqual(PR_CREATE);
    expect(logs).toContainEqual(['ship', 'nothing staged after git add -A; no leftover commit']);
  });

  it('logs the first five leftover paths and the remaining count', async () => {
    let statusCount = 0;
    const { commands, logs } = await runShip({
      git: {
        status: () => (++statusCount === 1 ? ' M one\n M two\n M three\n M four\n M five\n M six\n M seven\n' : ''),
      },
    });
    const recoveryLogIndex = logs.findIndex(([, msg]) => msg.includes('leftover'));
    const recoveryLog = logs[recoveryLogIndex][1];
    expect(recoveryLog).toContain('one, two, three, four, five (+2 more)');
    expect(recoveryLog).not.toMatch(/six|seven/);
    expect(recoveryLogIndex).toBeLessThan(commands.indexOf('git add -A'));
  });

  it('does not push or open a PR when there are no commits ahead of origin/main', async () => {
    const { result, calls, commands, logs } = await runShip({ git: { ahead: '0' } });

    expect(result).toEqual({ ok: false, reason: 'no commits ahead of origin/main' });
    expect(commands).toEqual([
      'git fetch origin main',
      'git status --porcelain',
      'git rev-list --count origin/main..HEAD',
      'git diff --quiet origin/main..HEAD',
    ]);
    expect(calls).toContainEqual(['pulls.list', expect.objectContaining({ state: 'closed' })]);
    expect(calls).not.toContainEqual(PR_CREATE);
    expect(logs).toContainEqual(['ship', `not recovering ${BRANCH}: no commits ahead of origin/main`]);
  });

  const nffStderr =
    " ! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs to 'https://github.com/on-par/software-factory'\nhint: Updates were rejected because the tip of your current branch is behind\n";
  it.each([
    [
      'an Error',
      new Error('remote rejected'),
      /^git push failed \(unknown\): remote rejected — aborting before PR creation$/,
    ],
    [
      'a non-fast-forward rejection',
      Object.assign(new Error('Command failed: git push'), { stderr: nffStderr }),
      /^git push failed \(non-fast-forward\): ! \[rejected\].*failed to push some refs.*— aborting before PR creation$/,
    ],
    [
      'a network failure',
      Object.assign(new Error('Command failed: git push'), {
        stderr:
          "fatal: unable to access 'https://github.com/on-par/software-factory/': Could not resolve host: github.com",
      }),
      /^git push failed \(network\): .*Could not resolve host/,
    ],
    ['a non-Error throw', 'boom', /^git push failed \(unknown\): boom — aborting before PR creation$/],
    ['an empty error', new Error(''), /^git push failed \(unknown\): no error output — aborting before PR creation$/],
  ])('aborts before PR creation when git push throws %s', async (_name, thrown, pattern) => {
    const { result, calls, logs, types } = await runShip({
      git: {
        extra: (command) => {
          if (command.startsWith('git push')) throw thrown;
          return undefined;
        },
      },
    });

    const shipLog = logs.find(([type, msg]) => type === 'ship' && msg.startsWith('git push failed'))?.[1] ?? '';
    expect(shipLog).toMatch(pattern);
    expect(shipLog).not.toContain('\n');
    expect(result).toEqual({ ok: false, reason: shipLog.replace(' — aborting before PR creation', '') });
    for (const type of ['ready', 'recovered', 'pr_opened']) expect(types).not.toContain(type);
    for (const name of ['pulls.create', 'issues.createComment', 'pulls.get', 'issues.get']) {
      expect(calls).not.toContainEqual([name, expect.anything()]);
    }
  });

  it('fails closed without creating a PR when the open-PR lookup errors', async () => {
    const octo = shipOctokit();
    octo.octokit.rest.pulls.list = async () => {
      throw new Error('list failed');
    };
    const { result, calls, logs } = await runShip({ octo });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain(`could not determine whether an open PR exists for ${BRANCH}`);
    expect(result.reason).toContain('list failed');
    expect(logs.some(([type, msg]) => type === 'ship' && msg.includes(result.reason ?? '\0'))).toBe(true);
    expect(calls).not.toContainEqual(PR_CREATE);
  });

  it('fails with a warn naming the PR, and logs no ready, when marking the PR ready for review throws (#3551)', async () => {
    const octo = shipOctokit();
    octo.octokit.rest.pulls.get = async () => {
      throw new Error('pulls.get failed');
    };
    const { result, logs, types } = await runShip({ octo });

    expect(result).toMatchObject({ ok: false, prNumber: 123 });
    expect(logs.some(([type, msg]) => type === 'warn' && msg.includes('PR #123'))).toBe(true);
    expect(types).not.toContain('ready');
  });

  it('reports fail and returns not ok when a PR cannot be created or found', async () => {
    const octo = shipOctokit();
    octo.octokit.rest.pulls.create = async () => ({ data: { number: 0 } });
    const { result, logs } = await runShip({ octo });

    expect(result).toEqual({ ok: false, reason: expect.any(String) });
    expect(logs).toContainEqual(['fail', `Could not create or find PR for ${BRANCH}`]);
  });
});

describe('shipPhase remote head verification (#735)', () => {
  const lsRemote = (respond: () => { stdout: string }) => (command: string) =>
    command === LS_REMOTE ? respond() : undefined;

  it('ignores an unrelated ref in the ls-remote listing', async () => {
    const { result, calls } = await runShip({
      git: {
        extra: lsRemote(() => ({
          stdout: `deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\trefs/heads/other/${BRANCH}\n${STUB_HEAD_SHA}\trefs/heads/${BRANCH}\n`,
        })),
      },
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(calls).toContainEqual(PR_CREATE);
  });

  const mismatchedSha = 'f'.repeat(40);
  it.each([
    [
      'mismatch',
      lsRemote(() => at(mismatchedSha)),
      new RegExp(
        `^remote head ${mismatchedSha} does not match local HEAD ${STUB_HEAD_SHA} for ${BRANCH} — aborting before PR creation$`,
      ),
      true,
    ],
    [
      'ls-remote throws',
      lsRemote(() => {
        throw Object.assign(new Error('Command failed: git ls-remote'), {
          stderr: 'fatal: could not read from remote repository\n',
        });
      }),
      /could not verify the remote head for ship-it\/23-self-heal.*fatal: could not read from remote repository/,
      true,
    ],
    ['no matching ref', lsRemote(() => ({ stdout: '' })), /no refs\/heads\/ship-it\/23-self-heal on origin/, true],
    [
      'rev-parse HEAD throws',
      (command: string) => {
        if (command === 'git rev-parse HEAD') throw new Error('fatal: not a git repository');
        return undefined;
      },
      /could not verify the remote head.*not a git repository/,
      false,
    ],
  ])('%s → no PR, non-success', async (_name, extra, pattern, lsRemoteRan) => {
    const { result, calls, logs, types, commands } = await runShip({ git: { extra } });

    expect(result).toEqual({ ok: false, reason: expect.any(String) });
    expect(calls).not.toContainEqual(PR_CREATE);
    expect(logs.some(([type, msg]) => type === 'ship' && pattern.test(msg))).toBe(true);
    expect(types).not.toContain('ready');
    expect(commands.some((c) => c.startsWith('git ls-remote'))).toBe(lsRemoteRan);
  });
});

describe('shipPhase inline work source (#507)', () => {
  it('titles and bodies the PR from a non-github work request without fetching the issue', async () => {
    const octo = shipOctokit();
    octo.octokit.rest.issues.get = async () => {
      throw new Error('issues.get should never be called for an inline work source');
    };
    const { result, calls } = await runShip({
      octo,
      issue: workKeyFromIssue(9000123),
      worktree: '/repo-factory-9000123',
      branch: 'ship-it/9000123-add-a-widget',
      work: {
        id: 'local-brief:../private/brief.md#abc123def456',
        kind: 'local-brief',
        title: 'Add a widget',
        reference: { externalId: 'abc123def4567890', url: 'file:///home/op/private/brief.md' },
      },
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    const [, createArgs] = calls.find(([name]) => name === 'pulls.create') as [string, any];
    expect(createArgs.title).toBe('Add a widget');
    expect(createArgs.body).toContain('## Summary\nAdd a widget.');
    expect(createArgs.body).not.toMatch(/local brief/i);
    for (const leak of ['abc123', 'sha256', 'local-brief:', 'brief.md', 'file://', 'Closes #', 'PLAN → BUILD']) {
      expect(createArgs.body).not.toContain(leak);
    }
  });

  it('links the open PR a stacked brief builds on instead of naming the brief', async () => {
    const octo = stubList(shipOctokit(), (args) => ({
      data: args.head === 'on-par:factory/9-a' ? [{ number: 41 }] : [],
    }));
    const { result, calls } = await runShip({
      octo,
      issue: workKeyFromIssue(9000124),
      worktree: '/repo-factory-9000124',
      branch: 'factory/9000124-add-a-gadget',
      baseBranch: 'factory/9-a',
      run: async (command: string) => {
        if (command.startsWith('git diff --quiet ')) throw new Error('trees differ');
        if (command.startsWith('git rev-list --count ')) return { stdout: '1\n' };
        return bareRun(command);
      },
      work: {
        id: 'local-brief:briefs/gadget.md#fedcba987654',
        kind: 'local-brief',
        title: 'Add a gadget',
        reference: { externalId: 'fedcba9876543210', url: 'file:///home/op/briefs/gadget.md' },
      },
    });

    expect(result.ok).toBe(true);
    const [, createArgs] = calls.find(([name]) => name === 'pulls.create') as [string, any];
    expect(createArgs.base).toBe('factory/9-a');
    expect(createArgs.body).toContain('## Summary\nAdd a gadget. Builds on #41.');
    for (const leak of [/local brief/i, /fedcba/, /sha256/, /gadget\.md/, /local-brief:/, /briefs\//]) {
      expect(createArgs.body).not.toMatch(leak);
    }
  });

  it('drops a tracker-style brief id from the PR title and summary, and diffs a stacked PR against its base', async () => {
    const commands: string[] = [];
    const { result, calls } = await runShip({
      issue: workKeyFromIssue(9000125),
      worktree: '/repo-factory-9000125',
      branch: 'factory/9000125-add-a-gizmo',
      baseBranch: 'factory/9-a',
      approvalGate: async () => ({ id: 'a1', approved: true, respondedAt: '2026-10-29T00:00:00.000Z' }),
      run: async (command: string) => {
        commands.push(command);
        if (command.startsWith('git rev-list --count ')) return { stdout: '1\n' };
        if (command.startsWith('git diff --quiet ')) throw new Error('trees differ');
        if (command === 'git diff --numstat origin/factory/9-a...HEAD') return { stdout: '2\t5\tsrc/a.ts' };
        return bareRun(command);
      },
      work: {
        id: 'local-brief:briefs/ARA-12.md#0123456789ab',
        kind: 'local-brief',
        title: 'ARA-12: Add a gizmo',
        reference: { externalId: '0123456789abcdef', url: 'file:///home/op/briefs/ARA-12.md' },
      },
    });

    expect(result.ok).toBe(true);
    const [, createArgs] = calls.find(([name]) => name === 'pulls.create') as [string, any];
    expect(createArgs.title).toBe('Add a gizmo');
    expect(createArgs.body).toContain('## Summary\nAdd a gizmo.');
    expect(`${createArgs.title}\n${createArgs.body}`).not.toMatch(/ARA-12|local brief|sha256/i);
    expect(createArgs.body).toContain('TypeScript net lines: -3');
    expect(commands.filter((cmd) => cmd === 'git diff --numstat origin/factory/9-a...HEAD')).toHaveLength(1);
    expect(commands).toContain('git diff --stat origin/factory/9-a...HEAD');
    expect(commands).not.toContain('git diff --stat origin/main...HEAD');
  });

  it('behaves exactly like today when work is a github-issue request (run-issue passthrough is inert)', async () => {
    const { result, calls } = await runShip({
      work: { id: 'github-issue:on-par/software-factory#23', kind: 'github-issue', title: 'Self-heal committed work' },
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(calls).toContainEqual([
      'pulls.create',
      expect.objectContaining({ title: 'Self-heal committed work (#23)', body: expect.stringContaining('Closes #23') }),
    ]);
  });
});

describe('shipPhase CI watch', () => {
  const existingPr = (checks: any[][]) => shipOctokit({ prDraft: false, prList: [{ number: 123 }], checks });

  it('logs CI green and stops polling once all checks complete successfully', async () => {
    const octo = existingPr([pending, pending, allSuccess]);
    const { result, logs } = await runShipWithTimers({ octo });

    expect(result).toEqual({ ok: true, prNumber: 123, ciOutcome: 'success' });
    expect(logs).toContainEqual(['ship', 'CI green for PR #123']);
    expect(logs.some(([, msg]) => msg.includes('CI failed'))).toBe(false);
    expect(logs).toContainEqual(['ready', 'PR #123 ready for review']);
    expect(octo.callCount()).toBe(3);
  });

  it('fails and leaves the PR unready once a check run fails', async () => {
    const octo = existingPr([pending, oneFailure]);
    const { result, logs, calls } = await runShipWithTimers({ octo });

    expect(result).toMatchObject({ ok: false, prNumber: 123, reason: 'CI failed for PR #123', ciOutcome: 'failure' });
    expect(logs).toContainEqual(['ship', 'CI failed for PR #123']);
    expect(logs.some(([, msg]) => msg.includes('CI green'))).toBe(false);
    expect(logs).not.toContainEqual(['ready', 'PR #123 ready for review']);
    expect(calls.some(([name]) => name === 'pulls.get' || name === 'graphql')).toBe(false);
    expect(octo.callCount()).toBe(4);
  });

  it('parks as infra-failure and logs ci-rescue-failed when the one rerun also fails for infra', async () => {
    const sha = 'ship-infra-sha-2366';
    const octo = existingPr([[{ id: 9, head_sha: sha, status: 'completed', conclusion: 'failure' }]]);
    (octo.octokit.rest as any).actions = {
      getJobForWorkflowRun: async () => ({
        data: {
          conclusion: 'failure',
          runner_id: 42,
          runner_name: 'r',
          steps: [],
          run_id: 7,
          run_attempt: 1,
          head_sha: sha,
        },
      }),
    };
    const rerunCalls: string[][] = [];
    const { result, types, logs } = await runShipWithTimers({
      octo,
      rerun: async (argv) => {
        rerunCalls.push([...argv]);
        return { ok: true };
      },
    });

    expect(result).toEqual({
      ok: false,
      prNumber: 123,
      reason: 'CI failed again for infrastructure reasons for PR #123 after one rerun',
      ciOutcome: 'infra-failure',
    });
    expect(rerunCalls).toHaveLength(1);
    expect(types).toContain('ci-rescue-failed');
    expect(logs).not.toContainEqual(['ready', 'PR #123 ready for review']);
  });

  const draftPending = {
    ok: true,
    prNumber: 123,
    ciOutcome: 'timeout',
    draft: true,
    ciPending: true,
    draftReason: 'ci-pending',
  };

  it('gives up after the 10-minute deadline, logging throttled progress and leaving the PR as draft', async () => {
    const octo = existingPr([pending]);
    (octo.octokit as any).rest.repos = {
      getCombinedStatusForRef: async () => ({ data: { total_count: 0, statuses: [], sha: 'deadbeef' } }),
    };
    const { result, logs, types } = await runShipWithTimers({ octo });

    expect(result).toEqual(draftPending);
    expect(logs.some(([, msg]) => /CI (green|failed)/.test(msg))).toBe(false);
    expect(logs).toContainEqual([
      'ship',
      'CI pending for PR #123: CI did not finish within 10 min; leaving PR as draft',
    ]);
    expect(logs).toContainEqual(['ready', 'PR #123 left as draft (CI pending)']);
    expect(types).not.toContain('timeout');
    const progress = logs.filter(
      ([type, msg]) =>
        type === 'ship' && /CI for PR #123: 1 pending, 0\/1 completed, \d+ min left before the CI timeout/.test(msg),
    );
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress.length).toBeLessThanOrEqual(11);
    expect(octo.callCount()).toBeGreaterThan(0);
    expect(octo.callCount()).toBeLessThanOrEqual(15);
  });

  it('keeps waiting past the old grace when the head has no checks', async () => {
    const octo = existingPr([[]]);
    (octo.octokit as any).rest.repos = {
      getCombinedStatusForRef: async () => ({ data: { total_count: 0, statuses: [], sha: 'deadbeef' } }),
    };
    const { result, logs } = await runShipWithTimers({ octo });

    expect(result).toMatchObject({ ok: true, prNumber: 123, ciOutcome: 'timeout' });
    expect(logs.some(([, msg]) => msg.includes('skipping CI wait'))).toBe(false);
  });

  it('still logs CI pending when watching CI throws on every poll (fail-closed retry exhausts as timeout, never rejects)', async () => {
    const octo = existingPr([allSuccess]);
    octo.octokit.rest.checks.listForRef = async () => {
      throw new Error('checks API unavailable');
    };
    const { result, logs } = await runShipWithTimers({ octo });

    expect(result).toEqual(draftPending);
    expect(logs).toContainEqual(['ready', 'PR #123 left as draft (CI pending)']);
  });
});

describe('shipPhase PR description and risk line', () => {
  it.each([
    [undefined, 'This PR was made by Software Factory'],
    ['  Custom {{repo}} footer  ', '  Custom {{repo}} footer  '],
    ['', 'Closes #23'],
  ] as const)('opens the PR with a short summary and footer %j', async (footer, ending) => {
    const dir = await tmp.make('ship-pr-body-test-');
    const specPath = join(dir, 'issue-23.md');
    await writeFile(
      specPath,
      [
        '---',
        'route: codex',
        '---',
        '# Spec: Self-heal committed work (#23)',
        '## Goal',
        'A crashed run leaves committed work with no PR. Recover it on the next run.',
        '## Files / approach',
        'Detect commits ahead of main in `ship.ts` and open the PR for them.',
        '## Tests',
        'Cover the recovery path in `ship.test.ts`.',
        '## Non-goals',
        'Recovering uncommitted work.',
        '',
      ].join('\n'),
    );
    const { result, calls } = await runShip({ worktree: dir, specPath, footer });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    const body = createBody(calls);
    expect(body).toContain('## What changed\nA crashed run leaves committed work with no PR.');
    expect(body).toContain('## Proof\n');
    for (const old of [
      '## Why',
      '## How',
      '## Tests',
      'route: codex',
      'Recovering uncommitted work.',
      'ship.ts | 12',
    ]) {
      expect(body).not.toContain(old);
    }
    expect(body).not.toMatch(/^\*\*Risk:\*\*/m);
    expect(body.endsWith(ending)).toBe(true);
    if (footer !== undefined) expect(body).not.toContain('This PR was made by Software Factory');
    expect(body).toContain('Closes #23');
  });

  it('adds the design artifact risk and rework rounds to the PR body', async () => {
    const dir = await tmp.make('ship-pr-risk-test-');
    const specPath = join(dir, 'issue-23.md');
    await writeFile(specPath, '---\nroute: codex\n---\n# Spec (#23)\n## Goal\nDo it.\n');
    await writeFile(
      join(dir, 'issue-23.design.json'),
      JSON.stringify({
        restatedProblem: 'p',
        approach: { chosen: 'c', rejected: [{ option: 'o', reason: 'r' }] },
        interfacesTouched: ['a.ts'],
        targetTypes: [{ name: 'T', file: 'a.ts', kind: 'changed' }],
        signatures: [{ symbol: 's', file: 'a.ts', signature: '() => void' }],
        callGraph: [{ from: 'a', to: 'b', note: 'n' }],
        behaviorContract: ['b'],
        verificationPlan: [{ command: 'npm test', passWhen: 'green' }],
        riskBlastRadius: 'Only ship.ts.',
        openQuestions: [],
      }),
    );
    const { calls } = await runShip({ worktree: dir, branch: 'ship-it/23-risk', specPath, reworkRounds: 1 });

    const body = createBody(calls);
    expect(body).toContain('**Risk:** Only ship.ts.');
    expect(body).toContain('Rework rounds: 1');
  });

  it('ignores a leftover <spec>.adr.json from an older run: no docs/adr write, no git add/commit, no adr_* logs', async () => {
    const worktree = await tmp.make('ship-no-adr-test-');
    await mkdir(join(worktree, 'docs', 'adr'), { recursive: true });
    await writeFile(
      join(worktree, 'issue-482.adr.json'),
      JSON.stringify([{ title: 'Stale draft', context: 'c', decision: 'd', consequences: 'q', status: 'proposed' }]),
    );
    const { result, commands, types } = await runShip({
      issue: workKeyFromIssue(482),
      worktree,
      branch: 'ship-it/482-adr-writer',
      specPath: join(worktree, 'issue-482.md'),
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(await readdir(join(worktree, 'docs', 'adr'))).toEqual([]);
    expect(commands.some((c) => c.startsWith('git add') || c.startsWith('git commit'))).toBe(false);
    expect(types.some((type) => type.startsWith('adr_'))).toBe(false);
  });
});

describe('shipPhase approval gate', () => {
  it('approves: gate resolving approved:true lets ship proceed and logs ship, then approval_requested, then approval_granted', async () => {
    const checkSummary = { failures: 0, passes: 3, skips: 0, total: 3, results: [] };
    const approvalGate = recorder(async () => ({ id: 'a1', approved: true, respondedAt: new Date().toISOString() }));
    const { result, calls, commands, logs, types } = await runShip({ approvalGate, checkSummary });

    expect(result.ok).toBe(true);
    expect(calls.filter((c) => c[0] === 'pulls.create')).toHaveLength(1);
    expect(approvalGate.calls).toMatchObject([
      [{ issue: 23, branch: BRANCH, worktree: '/repo-factory-23', checkSummary }],
    ]);
    expect(commands.filter((c) => c === 'git diff --stat origin/main...HEAD')).toHaveLength(1);
    const requestedIdx = types.indexOf('approval_requested');
    expect(types[0]).toBe('phase_started');
    expect(types.indexOf('ship')).toBe(1);
    expect(requestedIdx).toBeGreaterThan(1);
    expect(types.indexOf('approval_granted')).toBeGreaterThan(requestedIdx);
    expect(logs[requestedIdx][1]).toContain('checks: 3 pass, 0 fail, 0 skip');
    expect(createBody(calls)).not.toContain('ship.ts | 12');
  });

  it.each([
    ['not today', 'not today'],
    [undefined, 'denied'],
  ])('denies (reason %j): stops before push/PR and logs ship_denied', async (reason, expected) => {
    const approvalGate = async () => ({ id: 'a2', approved: false, reason, respondedAt: new Date().toISOString() });
    const { result, calls, commands, logs } = await runShip({ approvalGate });

    expect(result).toEqual({ ok: false, denied: true, deniedReason: expected });
    expect(calls).toEqual([]);
    expect(commands).toEqual(['git diff --stat origin/main...HEAD']);
    expect(logs).toContainEqual(['ship_denied', `ship denied for ${BRANCH}: ${expected}`]);
    expect(logs[0][0]).toBe('phase_started');
    expect(logs[1]).toEqual(['ship', `Starting ship phase for ${BRANCH}`]);
  });
});

describe('shipPhase duplicate-PR guard (#520)', () => {
  const merged = [{ number: 518, merged_at: '2026-07-29T05:39:10Z' }];
  const mergedOcto = (closed: unknown[] = merged) =>
    stubList(shipOctokit(), (args) => ({ data: args.state === 'closed' ? closed : [] }));
  const ship511 = (overrides: ShipOverrides) =>
    runShip({
      issue: workKeyFromIssue(511),
      worktree: '/repo-factory-511',
      branch: 'ship-it/511-baseline',
      ...overrides,
    });

  it('returns already-delivered without pushing when a squash-merge retry lands on an identical tree (the reported bug)', async () => {
    const { result, calls, commands, logs } = await ship511({ octo: mergedOcto(), git: { ahead: '2', landed: true } });

    expect(result).toEqual({ ok: true, prNumber: 518, alreadyDelivered: true });
    expect(commands).toContain('git fetch origin main');
    expect(commands.some((c) => c.startsWith('git push'))).toBe(false);
    expect(calls).not.toContainEqual(PR_CREATE);
    expect(logs).toContainEqual(['ship', expect.stringContaining('already delivered by merged PR #518')]);
  });

  it('refreshes the stale remote-tracking ref before the landed check, so a fresh fetch is what reveals delivery', async () => {
    let fetched = false;
    const { result, calls } = await ship511({
      octo: mergedOcto(),
      git: {
        ahead: '2',
        extra: (command) => {
          if (command === 'git fetch origin main') fetched = true;
          if (command === 'git diff --quiet origin/main..HEAD') {
            if (fetched) return { stdout: '' };
            throw new Error('stale ref shows differences');
          }
          return undefined;
        },
      },
    });

    expect(result).toEqual({ ok: true, prNumber: 518, alreadyDelivered: true });
    expect(calls).not.toContainEqual(PR_CREATE);
  });

  it('still refuses to duplicate when the tree is landed but no merged PR is found', async () => {
    const { result, calls, commands, logs } = await ship511({
      octo: mergedOcto([]),
      git: { ahead: '2', landed: true },
    });

    expect(result).toEqual({ ok: true, alreadyDelivered: true });
    expect(commands.some((c) => c.startsWith('git push'))).toBe(false);
    expect(calls).not.toContainEqual(PR_CREATE);
    expect(logs).toContainEqual(['ship', expect.stringContaining('HEAD tree matches origin/main')]);
  });

  it('reports delivered for a merge-commit merge (ahead-count 0 after fetch) with a prior merged PR', async () => {
    const { result, calls } = await ship511({ octo: mergedOcto(), git: { ahead: '0' } });

    expect(result).toEqual({ ok: true, prNumber: 518, alreadyDelivered: true });
    expect(calls).not.toContainEqual(PR_CREATE);
  });

  it('opens a new PR for genuinely new commits despite an older merged PR, even when git fetch origin main fails', async () => {
    const { result, calls, commands, logs } = await ship511({
      octo: mergedOcto(),
      git: {
        extra: (command) => {
          if (command === 'git fetch origin main') throw new Error('network unreachable');
          return undefined;
        },
      },
    });

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(commands).toContainEqual("git push -u origin 'ship-it/511-baseline'");
    expect(calls).toContainEqual(PR_CREATE);
    expect(logs).toContainEqual(['ship', expect.stringContaining('git fetch origin main failed')]);
  });
});

describe('findOpenPR / findMergedPR (#641)', () => {
  const lookup = (list: () => Promise<unknown>) => {
    const { octokit } = shipOctokit();
    octokit.rest.pulls.list = list as any;
    return octokit as any;
  };
  const boom = async () => {
    throw new Error('boom');
  };
  const error = { status: 'error', detail: expect.stringContaining('boom') };

  it.each([
    ['findOpenPR found', findOpenPR, async () => ({ data: [{ number: 7 }] }), { status: 'found', prNumber: 7 }],
    ['findOpenPR absent', findOpenPR, async () => ({ data: [] }), { status: 'absent' }],
    ['findOpenPR error is never absent', findOpenPR, boom, error],
    [
      'findMergedPR found',
      findMergedPR,
      async () => ({ data: [{ number: 9, merged_at: '2026-08-01T00:00:00Z' }] }),
      { status: 'found', prNumber: 9 },
    ],
    [
      'findMergedPR closed but not merged',
      findMergedPR,
      async () => ({ data: [{ number: 9, merged_at: null }] }),
      { status: 'absent' },
    ],
    ['findMergedPR error', findMergedPR, boom, error],
  ])('%s', async (_name, find, list, expected) => {
    expect(await find(lookup(list), 'on-par', 'software-factory', 'ship-it/23-x')).toEqual(expected);
  });
});

describe('shipPhase ambiguous-lookup fail-closed (#641)', () => {
  const flakyMergedLookup = () =>
    stubList(shipOctokit(), (_args, n) => {
      if (n === 1) return { data: [] };
      throw new Error('list failed');
    });

  it('fails closed when the merged-PR lookup errors and git has not proven the branch landed', async () => {
    const { result, logs } = await runShip({ octo: flakyMergedLookup(), git: { ahead: '0' } });

    expect(result).toEqual({ ok: false, reason: expect.any(String) });
    expect(logs.some(([type, msg]) => type === 'ship' && msg.includes('was already merged'))).toBe(true);
  });

  it('a proven-landed tree overrides a merged-PR lookup error', async () => {
    const { result, calls } = await runShip({ octo: flakyMergedLookup(), git: { ahead: '0', landed: true } });

    expect(result).toEqual({ ok: true, alreadyDelivered: true });
    expect(calls).not.toContainEqual(PR_CREATE);
  });
});

describe('shipPhase pulls.create 422 already-exists recovery (#641)', () => {
  const alreadyExists = () =>
    Object.assign(new Error('Validation Failed'), {
      status: 422,
      response: { data: { errors: [{ message: 'A pull request already exists for on-par:ship-it/23-x.' }] } },
    });

  it.each([
    [[{ number: 456 }], { ok: true, prNumber: 456 }, 'recovered', 'already existed for'],
    [[], { ok: false, reason: expect.any(String) }, 'ship', 're-querying did not find it'],
  ])('re-queries after a 422 already-exists (second list %j)', async (secondList, expected, logType, logText) => {
    const octo = stubList(shipOctokit(), (_args, n) => ({ data: n === 1 ? [] : secondList }));
    octo.octokit.rest.pulls.create = async () => {
      throw alreadyExists();
    };
    const { result, logs } = await runShip({ octo });

    expect(result).toEqual(expected);
    expect(logs.some(([type, msg]) => type === logType && msg.includes(logText))).toBe(true);
  });

  it.each([
    Object.assign(new Error('Internal Server Error'), { status: 500 }),
    Object.assign(new Error('No commits between main and ship-it/23-x'), { status: 422 }),
  ])('propagates a pulls.create rejection that is not an already-exists 422: %s', async (err) => {
    const octo = shipOctokit();
    octo.octokit.rest.pulls.create = async () => {
      throw err;
    };
    await expect(runShip({ octo })).rejects.toThrow(err.message);
  });
});

describe('shipPhase lifecycle events', () => {
  async function shipWithBus(issue: number, git: GitScript) {
    const bus = createLifecycleBus();
    const received: any[] = [];
    bus.on((e) => received.push(e));
    await runShip({
      issue: workKeyFromIssue(issue),
      worktree: `/repo-factory-${issue}`,
      branch: `ship-it/${issue}-lifecycle`,
      git,
      bus,
      laneId: 'lane-1',
    });
    return received;
  }

  it('emits started then done on the success path, validated against the shared schema', async () => {
    const received = await shipWithBus(591, {});

    expect(received.map((e) => ({ phase: e.phase, status: e.status }))).toEqual([
      { phase: 'ship', status: 'started' },
      { phase: 'ship', status: 'done' },
    ]);
    for (const event of received) {
      expect(event).toMatchObject({ laneId: 'lane-1', issueId: '591', worktreePath: '/repo-factory-591' });
      expect(() => LaneLifecycleEventSchema.parse(event)).not.toThrow();
    }
  });

  it('emits started then failed when there are no commits ahead of origin/main', async () => {
    const received = await shipWithBus(592, { ahead: '0' });

    expect(received.map((e) => e.status)).toEqual(['started', 'failed']);
    expect(received[1].detail.length).toBeGreaterThan(0);
  });
});

describe('shipPhase stale remote branch leased push (#1869)', () => {
  const RECORDED = 'b'.repeat(40);

  function shipStale(lsRemoteBeforePush: { stdout: string } | Error, pushError?: Error) {
    let pushed = false;
    return runShip({
      recordedRemoteSha: RECORDED,
      git: {
        extra: (command) => {
          if (command.startsWith('git push')) {
            if (pushError) throw pushError;
            pushed = true;
            return { stdout: '' };
          }
          if (command !== LS_REMOTE || pushed) return undefined;
          if (lsRemoteBeforePush instanceof Error) throw lsRemoteBeforePush;
          return lsRemoteBeforePush;
        },
      },
    });
  }

  it('remote unchanged → leased push, verified, PR created', async () => {
    const { result, calls, commands, logs } = await shipStale(at(RECORDED));

    expect(result).toEqual({ ok: true, prNumber: 123 });
    expect(commands).toContain(`git push '--force-with-lease=${BRANCH}:${RECORDED}' -u origin '${BRANCH}'`);
    expect(commands).not.toContain(`git push -u origin '${BRANCH}'`);
    expect(commands.some((c) => /--force(\s|$)/.test(c))).toBe(false);
    expect(logs).toContainEqual([
      'ship',
      `remote head ${STUB_HEAD_SHA} matches local HEAD ${STUB_HEAD_SHA} for ${BRANCH}`,
    ]);
    expect(calls).toContainEqual(PR_CREATE);
  });

  it('remote moved → fails closed naming both SHAs, nothing pushed', async () => {
    const moved = 'c'.repeat(40);
    const { result, calls, commands, logs, types } = await shipStale(at(moved));

    expect(result.ok).toBe(false);
    expect(result.reason).toContain(RECORDED);
    expect(result.reason).toContain(moved);
    expect(commands.some((c) => c.startsWith('git push'))).toBe(false);
    expect(calls).not.toContainEqual(PR_CREATE);
    expect(types).not.toContain('ready');
    expect(logs.some(([type, msg]) => type === 'ship' && msg.includes(RECORDED) && msg.includes(moved))).toBe(true);
  });

  it('ls-remote throws → fails closed, nothing pushed', async () => {
    const { result, calls, commands } = await shipStale(new Error('network down'));

    expect(result.ok).toBe(false);
    expect(result.reason).toContain(RECORDED);
    expect(result.reason).toContain('network down');
    expect(commands.some((c) => c.startsWith('git push'))).toBe(false);
    expect(calls).not.toContainEqual(PR_CREATE);
  });

  it('remote branch gone → plain push', async () => {
    const { result, commands } = await shipStale({ stdout: '' });

    expect(result.ok).toBe(true);
    expect(commands).toContain(`git push -u origin '${BRANCH}'`);
    expect(commands.some((c) => c.includes('--force'))).toBe(false);
  });

  it('lease rejected → fails closed as non-fast-forward', async () => {
    const err = Object.assign(new Error('push failed'), { stderr: `! [rejected] ${BRANCH} -> ${BRANCH} (stale info)` });
    const { result, calls, logs } = await shipStale(at(RECORDED), err);

    expect(result.ok).toBe(false);
    expect(result.reason).toContain(RECORDED);
    expect(logs.some(([, msg]) => msg.includes('(non-fast-forward)'))).toBe(true);
    expect(calls).not.toContainEqual(PR_CREATE);
  });
});
