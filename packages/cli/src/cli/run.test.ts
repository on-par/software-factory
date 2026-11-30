// packages/cli/src/cli/run.test.ts — factory run tests, moved from cli-commands.test.ts (#2800)

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  errored,
  h,
  installShipHarness,
  logged,
  ops,
  paths,
  runMainWith,
  trackEnv,
} from './test-support/ship-harness.js';

installShipHarness();

const runMain = (...args: string[]) => runMainWith(undefined, ...args);

describe('cli', () => {
  describe('run', () => {
    it('names the branch with the default factory prefix when --branch-prefix is omitted', async () => {
      writeFileSync(paths().queue, '# header\napp 5\n');
      const branches: string[] = [];
      h.setupWorktreeImpl = async (_r, branch) => {
        branches.push(branch);
      };
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      expect(branches[0]).toEqual(expect.stringMatching(/^factory\/\d+-/));
    });

    it('names the branch and worktree with --branch-prefix sf', async () => {
      writeFileSync(paths().queue, '# header\napp 5\n');
      const calls: string[][] = [];
      h.setupWorktreeImpl = async (_r, branch, worktree) => {
        calls.push([branch, worktree]);
      };
      const res = await runMain('run', '--local-queue', '--branch-prefix', 'sf');
      expect(res.exited).toBe(false);
      expect(calls[0][0]).toEqual(expect.stringMatching(/^sf\/\d+-/));
      expect(calls[0][1]).toContain('-factory-sf-');
    });
    it('exits 2 when the queue file is missing', async () => {
      rmSync(paths().queue, { force: true });
      const res = await runMain('run', '--local-queue');
      expect(res).toEqual({ exited: true, code: 2 });
    });

    it('skips claiming new work and leaves .factory/STOP in place when STOP is present at the top of a run', async () => {
      writeFileSync(paths().queue, '# header\napp 1\napp 2\ndocs 3\n');
      writeFileSync(paths().stop, '');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      expect(existsSync(paths().stop)).toBe(true);
      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('"type":"stopped"');
      expect(events).not.toContain('run-done');
      expect(logged() + errored()).toContain('.factory/STOP present');
    });

    it('runs worktree gc before lanes when worktree.autoGcOnRun is true', async () => {
      h.factoryConfig = {
        merge: { auto: false, comment: '' },
        worktree: { parent: '../', gcTtlDays: 7, autoGcOnRun: true, stateBackupKeep: 3, stateBackupMaxAgeDays: 7 },
      };
      writeFileSync(paths().queue, '# header\napp 1\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      expect(ops.sweepWorktrees).toHaveBeenCalledWith(
        expect.objectContaining({ repoRoot: h.repoRoot, ttlDays: 7, repo: h.ghRepo }),
        expect.objectContaining({ octokit: expect.anything() }),
      );
      expect(ops.formatGcReport).toHaveBeenCalled();
    });

    it('does not run worktree gc when worktree.autoGcOnRun is false', async () => {
      h.factoryConfig = {
        merge: { auto: false, comment: '' },
        worktree: { parent: '../', gcTtlDays: 7, autoGcOnRun: false, stateBackupKeep: 3, stateBackupMaxAgeDays: 7 },
      };
      writeFileSync(paths().queue, '# header\napp 1\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      expect(ops.sweepWorktrees).not.toHaveBeenCalled();
    });

    it('proceeds with the run even when worktree gc rejects', async () => {
      h.factoryConfig = {
        merge: { auto: false, comment: '' },
        worktree: { parent: '../', gcTtlDays: 7, autoGcOnRun: true, stateBackupKeep: 3, stateBackupMaxAgeDays: 7 },
      };
      ops.sweepWorktrees.mockRejectedValueOnce(new Error('gc boom'));
      writeFileSync(paths().queue, '# header\napp 1\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('gc boom');
      expect(events).toContain('run-done');
    });

    it('skips malformed queue lines, starts lanes only for valid entries, and warns', async () => {
      writeFileSync(paths().queue, '# header\napp 1\napp abc\ndocs 3\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);
      const err = errored();
      expect(err).toContain('malformed');
      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain(`lane 'app' started (1 issues)`);
      expect(events).toContain(`lane 'docs' started (1 issues)`);
      expect(events).toContain('run-done');
      expect(events + err).not.toContain('NaN');
    });

    it('records trust outcomes after a run when the queue has issues', async () => {
      writeFileSync(paths().queue, 'app 1\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);

      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('"type":"trust-sweep"');
      expect(events).not.toContain('trust outcome sweep partial');
    });

    it('run: the post-run trust sweep reconstructs an admin-merged PR from GitHub (#2342)', async () => {
      writeFileSync(paths().queue, 'app 1\n');
      h.octokit.rest.pulls.list = vi.fn(async ({ state }: any) =>
        state === 'all'
          ? {
              data: [
                {
                  number: 5,
                  head: { ref: 'factory/1-fix-it' },
                  state: 'closed',
                  merged_at: new Date().toISOString(),
                  closed_at: null,
                },
              ],
            }
          : { data: [] },
      );
      h.octokit.rest.pulls.listCommits = vi.fn(async () => ({ data: [] }));
      h.octokit.rest.pulls.listReviews = vi.fn(async () => ({ data: [] }));
      h.octokit.rest.pulls.get = vi.fn(async () => ({ data: { merged_by: { login: 'patrob' } } }));
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);

      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('"type":"trust-sweep"');
      expect(events).not.toContain('trust outcome sweep partial');
    });

    it('run: a GitHub failure during the post-run reconstruction marks the trust sweep partial (#2342)', async () => {
      writeFileSync(paths().queue, 'app 1\n');
      h.octokit.rest.pulls.list = vi.fn(async ({ state }: any) => {
        if (state === 'all') throw new Error('boom');
        return { data: [] };
      });
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);

      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('trust outcome sweep partial');
      expect(events).toContain('run-done');
    });

    it('run: skips the post-run GitHub sweep when core remaining is under 20%, marking the trust sweep partial', async () => {
      writeFileSync(paths().queue, 'app 1\n');
      const core = { limit: 5000, remaining: 300 };
      h.octokit.rest.rateLimit.get = vi.fn(async () => ({ data: { resources: { core } } }));
      h.octokit.rest.pulls.list = vi.fn(async () => ({ data: [] }));
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);

      expect(h.octokit.rest.pulls.list).not.toHaveBeenCalledWith(expect.objectContaining({ state: 'all' }));
      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('trust outcome sweep partial');
      expect(events).toContain('GitHub REST core budget low: 300/5000 remaining');
    });

    it('run: a second run reuses the PR sweep cache instead of re-fetching merged PRs', async () => {
      writeFileSync(paths().queue, 'app 1\n');
      const pr = { number: 5, head: { ref: 'factory/1-fix-it' }, state: 'closed', merged_at: '2026-10-01T00:00:00Z' };
      h.octokit.rest.pulls.list = vi.fn(async ({ state }: any) =>
        state === 'all' ? { data: [{ ...pr, closed_at: null, updated_at: '2026-10-01T00:00:00Z' }] } : { data: [] },
      );
      h.octokit.rest.pulls.listCommits = vi.fn(async () => ({ data: [] }));
      h.octokit.rest.pulls.listReviews = vi.fn(async () => ({ data: [] }));
      await runMain('run', '--local-queue');
      await runMain('run', '--local-queue');

      expect(h.octokit.rest.pulls.listCommits).toHaveBeenCalledTimes(1);
      expect(existsSync(join(paths().state, 'pr-sweep-cache.json'))).toBe(true);
    });

    it('does not run the trust sweep when the queue has no entries', async () => {
      writeFileSync(paths().queue, '# header\n');
      const res = await runMain('run', '--local-queue');
      expect(res.exited).toBe(false);

      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('run-done');
      expect(events).not.toContain('trust-sweep');
    });

    it('without --local-queue, discovers lanes from GitHub Issues instead of the queue file, and finishes cleanly when nothing is queued', async () => {
      rmSync(paths().queue, { force: true });
      const res = await runMain('run');
      expect(res.exited).toBe(false);
      expect(h.octokit.rest.issues.listForRepo).toHaveBeenCalled();
      const events = readFileSync(paths().events, 'utf-8');
      expect(events).toContain('run-done');
      expect(events).not.toContain('trust-sweep');
    });

    it('logs each prerequisite deferral once per run and rechecks it on a fresh run', async () => {
      rmSync(paths().queue, { force: true });
      const labelsByIssue = new Map([
        [3258, ['factory:queued', 'factory:lane:app', 'factory:order:1']],
        [3259, ['factory:queued', 'factory:lane:app', 'factory:order:2']],
      ]);
      h.octokit.rest.issues.listForRepo = vi.fn(async () => ({
        data: [...labelsByIssue].map(([number, labels]) => ({ number, title: `Issue ${number}`, labels })),
      }));
      h.octokit.rest.issues.get = vi.fn(async ({ issue_number }: any) => ({
        data: {
          number: issue_number,
          title: `Issue ${issue_number}`,
          body: `Prerequisite: #${issue_number - 1}`,
        },
      }));
      h.octokit.rest.issues.listLabelsOnIssue = vi.fn(async ({ issue_number }: any) => ({
        data: (labelsByIssue.get(issue_number) ?? []).map((name) => ({ name })),
      }));
      h.octokit.rest.issues.listLabelsForRepo = vi.fn(async () => ({ data: [] }));
      h.octokit.rest.issues.createLabel = vi.fn(async () => ({}));
      h.octokit.rest.issues.addLabels = vi.fn(async () => ({}));
      h.octokit.rest.issues.removeLabel = vi.fn(async () => ({}));
      h.octokit.graphql = vi.fn(async (query: string, variables: any) => {
        if (!query.includes('QueuePrerequisite')) {
          return { repository: { pullRequest: { id: 'PR_ID', isDraft: false, mergeStateStatus: 'CLEAN' } } };
        }
        if (variables.number === 3257) throw new Error('rate limited');
        return { repository: { issue: { state: 'OPEN' } } };
      });

      const firstRun = await runMain('run');
      expect(firstRun.exited).toBe(false);
      const firstEvents = readFileSync(paths().events, 'utf-8');
      const deferredLines = firstEvents.split('\n').filter((line) => line.includes('"type":"issue_deferred"'));
      expect(deferredLines).toHaveLength(2);
      expect(deferredLines.join('\n')).toContain('#3257');
      expect(deferredLines.join('\n')).toContain('#3258');
      expect(deferredLines.join('\n')).toContain('rate limited');
      expect(firstEvents).not.toContain('"type":"parked"');
      expect(firstEvents).not.toContain('"type":"plan"');
      expect(h.octokit.rest.issues.addLabels).not.toHaveBeenCalled();
      expect(logged()).not.toContain('waiting for prerequisites');

      await runMain('run');
      const allDeferredLines = readFileSync(paths().events, 'utf-8')
        .split('\n')
        .filter((line) => line.includes('"type":"issue_deferred"'));
      expect(allDeferredLines).toHaveLength(4);
    });

    it('auto-merge flag: factory run --auto-merge records the positive override in run-flags.json', async () => {
      writeFileSync(paths().queue, '# header\n');
      const res = await runMain('run', '--local-queue', '--auto-merge');
      expect(res.exited).toBe(false);
      expect(JSON.parse(readFileSync(paths().runFlags, 'utf-8'))).toEqual({ autoMerge: true });
    });

    it('auto-merge flag: factory run --no-auto-merge records the negative override in run-flags.json', async () => {
      writeFileSync(paths().queue, '# header\n');
      const res = await runMain('run', '--local-queue', '--no-auto-merge');
      expect(res.exited).toBe(false);
      expect(JSON.parse(readFileSync(paths().runFlags, 'utf-8'))).toEqual({ autoMerge: false });
    });

    it('auto-merge flag: a later flagless factory run clears the recorded override', async () => {
      writeFileSync(paths().queue, '# header\n');
      await runMain('run', '--local-queue', '--auto-merge');
      expect(existsSync(paths().runFlags)).toBe(true);
      await runMain('run', '--local-queue');
      expect(existsSync(paths().runFlags)).toBe(false);
    });

    describe('macOS keychain preflight (#1014)', () => {
      let originalPlatform: NodeJS.Platform;

      beforeEach(() => {
        trackEnv('TMUX', 'ANTHROPIC_API_KEY');
        originalPlatform = process.platform;
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        h.claudeAvailable = true;
        delete process.env.TMUX;
        delete process.env.ANTHROPIC_API_KEY;
        writeFileSync(paths().queue, 'app 1\n');
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      });

      it('aborts before claiming any issue when the keychain is unreadable inside tmux', async () => {
        process.env.TMUX = '/tmp/tmux-1000/default,1234,0';
        h.execSyncImpl = (cmd: string) => {
          if (cmd.includes('find-generic-password')) throw new Error('SecKeychainSearchCopyNext: exit 44');
          return '';
        };
        await expect(runMain('run', '--local-queue')).rejects.toThrow(/tmux/);
        const events = readFileSync(paths().events, 'utf-8');
        expect(events).toContain('environment_warning');
        expect(events).toContain('local_auth');
        expect(events).not.toContain(`lane 'app' started`);
      });

      it('warns but proceeds when the keychain is unreadable outside tmux', async () => {
        h.execSyncImpl = (cmd: string) => {
          if (cmd.includes('find-generic-password')) throw new Error('SecKeychainSearchCopyNext: exit 44');
          return '';
        };
        const res = await runMain('run', '--local-queue');
        expect(res.exited).toBe(false);
        const events = readFileSync(paths().events, 'utf-8');
        expect(events).toContain('run-done');
      });

      it('proceeds when the login keychain entry is readable', async () => {
        h.execSyncImpl = () => '';
        const res = await runMain('run', '--local-queue');
        expect(res.exited).toBe(false);
        const events = readFileSync(paths().events, 'utf-8');
        expect(events).toContain('run-done');
      });

      it('skips the probe when the claude CLI is not on PATH', async () => {
        h.claudeAvailable = false;
        h.execSyncImpl = () => {
          throw new Error('security should not be invoked when claude is unavailable');
        };
        const res = await runMain('run', '--local-queue');
        expect(res.exited).toBe(false);
        const events = readFileSync(paths().events, 'utf-8');
        expect(events).toContain('run-done');
      });

      it('skips the probe when ANTHROPIC_API_KEY auth is in use', async () => {
        process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
        h.execSyncImpl = () => {
          throw new Error('security should not be invoked when using ANTHROPIC_API_KEY');
        };
        const res = await runMain('run', '--local-queue');
        expect(res.exited).toBe(false);
        const events = readFileSync(paths().events, 'utf-8');
        expect(events).toContain('run-done');
      });
    });
  });
});
