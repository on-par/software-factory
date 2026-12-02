import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ModelDiagnosis } from '@on-par/factory-core';
import { getFactoryPaths, readPortLeases, toWorkKey, workKeyFromIssue } from '@on-par/factory-core';
import type { QueueBackend } from '@on-par/factory-core/internal';
import { createTempDirs, fakeOctokit } from '@on-par/factory-core/testing';
import { RunLockHeldError, type withScopedRunLock } from '@on-par/factory-core/internal';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertValidProduct,
  CliExitError,
  errorDetail,
  formatDoctorReport,
  repoDefinedTag,
  modelStatusIcon,
  getCliVersion,
  hasReachableWorker,
  InvalidProductNameError,
  cmdFeedback,
  cmdFilingPreview,
  readOriginSlug,
  runFeedbackCommand,
  issueFromFactoryBranch,
  laneQueueDeps,
  LaneParkError,
  listOpenFactoryPRs,
  main,
  parkEvents,
  parkReasonFor,
  planRunLanes,
  tuiQueueReader,
  preflightQueuedIssue,
  HELP_FOOTER_TEXT,
  PREREQUISITES_TEXT,
  readActiveProduct,
  resolveEnvironmentAcquirer,
  resolveLaneBaseUrl,
  sweepBetweenLaneIssues,
  scaffoldConstitution,
  startLaneProxy,
  sweepApprovedPRs,
  triageNoProposalError,
  triageProposalMessage,
  withRepoRunLock,
} from './cli/index.js';
// prettier-ignore
import { findOpenPRForIssue, isPermanentMergeCheckError, isPrMerged, MERGE_CHECK_FAILURE_BUDGET_MS, MERGE_CHECK_MAX_CONSECUTIVE_FAILURES, prLookupFailure, waitForMerge } from './cli/land.js';
// prettier-ignore
import { AwaitMergeStoppedError, AwaitingReviewError, CiFailedError, CiInfraError, CiUnverifiedError, getPullRequestLandState, isHeadModifiedMergeError, isReviewRequiredMergeError, LandConflictError, LandFailureError, landOpenPullRequest, markPullRequestReady, squashMergeAndDelete } from './cli/land-pr.js';

const tmp = createTempDirs();
afterAll(() => tmp.cleanup());

const httpError = (message: string, extra: Record<string, unknown>) => Object.assign(new Error(message), extra);

describe('cli', () => {
  beforeEach(() => {
    vi.stubEnv('FACTORY_MERGE', undefined);
    vi.stubEnv('FACTORY_MERGE_ADMIN', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exports the main entrypoint', () => {
    expect(typeof main).toBe('function');
  });

  it('formats the triage proposal message, or null for an empty proposal', () => {
    const message = triageProposalMessage(
      'lane-a 1\nlane-b 2\n',
      '/repo/.factory/queue.proposed',
      '/repo/.factory/queue',
    );
    expect(message).toContain('lane-a 1\nlane-b 2');
    expect(message).toContain('factory triage accept');
    expect(triageProposalMessage('', '/repo/.factory/queue.proposed', '/repo/.factory/queue')).toBeNull();
    expect(triageProposalMessage('   \n  ', '/repo/.factory/queue.proposed', '/repo/.factory/queue')).toBeNull();
  });

  it.each([
    [{ stderr: '  boom on stderr  \n', message: 'boom message' }, 'boom on stderr'],
    [{ message: 'boom message' }, 'boom message'],
    [{ stderr: '', message: 'boom message' }, 'boom message'],
    [{ stderr: '   ', message: 'boom message' }, 'boom message'],
    ['boom', 'boom'],
    [null, 'null'],
    [undefined, 'undefined'],
  ])('errorDetail(%j) is %j', (input, expected) => {
    expect(errorDetail(input)).toBe(expected);
  });

  it('triageNoProposalError includes the planner failure only when present', () => {
    const err = triageNoProposalError(new Error('claude: command not found'));
    expect(err.code).toBe(1);
    expect(err.message).toContain('triage produced no proposal');
    expect(err.message).toContain('planner failed: claude: command not found');
    const bare = triageNoProposalError(undefined);
    expect(bare.code).toBe(1);
    expect(bare.message).toBe('triage produced no proposal');
  });

  it('prLookupFailure returns a LandFailureError with code 5 and the issue/branch/detail', () => {
    const err = prLookupFailure(42, 'ship-it/42-x', new Error('rate limited'));
    expect(err).toBeInstanceOf(LandFailureError);
    expect(err.code).toBe(5);
    for (const part of ['#42', 'ship-it/42-x', 'rate limited']) expect(err.message).toContain(part);
  });

  describe('startLaneProxy', () => {
    const settings = { enabled: true, port: 80, domain: 'factory.localhost' };
    let paths: any;
    const run = (proxy: any, over: Partial<typeof settings> = {}) => {
      const events: any[] = [];
      const proxyCalls: unknown[] = [];
      const createProxy = (opts: unknown) => {
        if (!proxy) throw new Error('createProxy must not run when disabled');
        proxyCalls.push(opts);
        return proxy;
      };
      const result = startLaneProxy(
        paths,
        { ...settings, ...over },
        {
          createProxy,
          emitEvent: (...args: any[]) => events.push(args),
        },
      );
      return { result, events, proxyCalls };
    };

    beforeEach(async () => {
      const dir = await tmp.make('cli-proxy-');
      paths = {
        ports: join(dir, 'ports.json'),
        proxyState: join(dir, 'proxy.json'),
        events: join(dir, 'events.ndjson'),
      };
    });

    it('does nothing when the proxy feature is disabled', async () => {
      const { result, events } = run(undefined, { enabled: false });
      expect((await result).proxy).toBeUndefined();
      expect(events).toHaveLength(0);
    });

    it('starts the proxy and emits exactly one environment_proxy event on success', async () => {
      const stubProxy = { server: {} as any, port: 80, start: async () => 80, stop: async () => {} };
      const { result, events, proxyCalls } = run(stubProxy);
      expect((await result).proxy).toBe(stubProxy);
      expect(proxyCalls).toEqual([{ registryFile: paths.ports, domain: 'factory.localhost', port: 80 }]);
      expect(events).toEqual([
        [paths.events, 'environment_proxy', 'all', expect.stringContaining('lane proxy listening on 127.0.0.1:80')],
      ]);
    });

    it('emits exactly one environment_proxy_unavailable event and returns no proxy when start() rejects', async () => {
      const start = async () => Promise.reject(new Error('EACCES: permission denied'));
      const { result, events } = run({ server: {} as any, port: 80, start, stop: async () => {} });
      expect((await result).proxy).toBeUndefined();
      expect(events).toEqual([
        [
          paths.events,
          'environment_proxy_unavailable',
          'all',
          expect.stringContaining('proxy unavailable (EACCES: permission denied)'),
        ],
      ]);
    });
  });

  describe('resolveLaneBaseUrl', () => {
    const paths = { proxyState: '/repo/.factory/proxy.json' } as any;
    const settings = { enabled: true, port: 80, domain: 'factory.localhost' };
    const alive = (domain: string) => () => ({ version: 1 as const, pid: 1, port: 80, domain, startedAt: 'now' });

    it.each([
      { name: 'the proxy feature is disabled', enabled: false, port: 3142 },
      { name: 'there is no leased appPort', enabled: true, port: undefined },
    ])('returns an empty note when $name', ({ enabled, port }) => {
      const result = resolveLaneBaseUrl(paths, { ...settings, enabled }, '/repo/ship-it-1', port, {
        isRunning: alive('factory.localhost'),
      });
      expect(result).toEqual({ note: '' });
    });

    it('returns the stable lane URL when a matching-domain proxy is alive', () => {
      const result = resolveLaneBaseUrl(paths, settings, '/repo/ship-it-1', 3142, {
        isRunning: alive('factory.localhost'),
      });
      expect(result.baseUrl).toBe('http://ship-it-1.factory.localhost');
      expect(result.note).toContain('http://ship-it-1.factory.localhost');
    });

    it.each([
      { name: 'the proxy is not running', isRunning: () => undefined },
      { name: 'the running proxy is on a different domain', isRunning: alive('other.localhost') },
    ])('returns a port-based note (no baseUrl) when $name', ({ isRunning }) => {
      const result = resolveLaneBaseUrl(paths, settings, '/repo/ship-it-1', 3142, { isRunning });
      expect(result.baseUrl).toBeUndefined();
      expect(result.note).toContain('http://127.0.0.1:3142');
    });
  });

  describe('resolveEnvironmentAcquirer', () => {
    let paths: any;
    const baseOpts = (overrides: Partial<Parameters<typeof resolveEnvironmentAcquirer>[0]> = {}) => ({
      laneSandboxRuntime: 'none' as const,
      paths,
      worktree: '/repo/.worktrees/654',
      branch: 'ship-it/654',
      range: [4000, 4999] as [number, number],
      processGroupGraceMs: 1000,
      log: () => {},
      ...overrides,
    });

    beforeEach(async () => {
      const dir = await tmp.make('cli-env-acquirer-');
      paths = { ports: join(dir, 'ports.json'), portsLock: join(dir, 'ports.lock') };
    });

    it('returns undefined and logs a skip for concurrent docker-sandbox lanes, leasing no port', () => {
      const logged: unknown[][] = [];
      const log = (...args: unknown[]) => logged.push(args);
      for (const worktree of ['/repo/.worktrees/654a', '/repo/.worktrees/654b']) {
        expect(resolveEnvironmentAcquirer(baseOpts({ laneSandboxRuntime: 'docker-sandbox', worktree, log }))).toBe(
          undefined,
        );
      }
      expect(logged).toContainEqual([
        'environment_lease',
        expect.stringContaining('docker-sandbox lane /repo/.worktrees/654a binds its port inside its own microVM'),
      ]);
      expect(readPortLeases(paths.ports)).toEqual([]);
    });

    it('returns an acquirer function for non-docker-sandbox runtimes', () => {
      for (const laneSandboxRuntime of ['sandbox-exec', 'none'] as const) {
        expect(typeof resolveEnvironmentAcquirer(baseOpts({ laneSandboxRuntime }))).toBe('function');
      }
    });
  });

  const pullsList = (list: (args: any) => Promise<unknown>): any => ({ rest: { pulls: { list } } });

  it.each([
    { name: 'a merged PR on the head branch', data: [{ merged_at: '2026-01-01T00:00:00Z' }], merged: true },
    { name: 'no merged PR', data: [{ merged_at: null }], merged: false },
    {
      name: 'a fresh open PR reusing an older merged branch name',
      data: [
        { number: 41, merged_at: '2026-08-10T00:00:00Z' },
        { number: 44, merged_at: null },
      ],
      merged: false,
    },
    {
      name: 'a reused branch whose newest PR landed',
      data: [
        { number: 41, merged_at: '2026-08-10T00:00:00Z' },
        { number: 44, merged_at: '2026-08-14T00:00:00Z' },
      ],
      merged: true,
    },
  ])('isPrMerged reports $merged for $name', async ({ data, merged }) => {
    const octokit = pullsList(async ({ head }) => (head === 'on-par:ship-it/22-x' ? { data } : { data: [] }));
    expect(await isPrMerged(octokit, 'on-par', 'software-factory', 'ship-it/22-x')).toBe(merged);
  });

  it('propagates API failures from isPrMerged and findOpenPRForIssue', async () => {
    const octokit = pullsList(async () => Promise.reject(new Error('rate limited')));
    await expect(isPrMerged(octokit, 'on-par', 'software-factory', 'ship-it/22-x')).rejects.toThrow('rate limited');
    await expect(findOpenPRForIssue(octokit, 'on-par', 'software-factory', 19)).rejects.toThrow('rate limited');
  });

  const unrelatedPr = (n: number) => ({ number: n, body: 'Closes #7', head: { ref: `ship-it/${n}-unrelated` } });
  const matchingPr = (number: number) => ({
    number,
    body: 'Fixes some things.\n\nCloses #19',
    head: { ref: 'ship-it/19-renamed-title', sha: `sha-${number}`, repo: { full_name: 'on-par/software-factory' } },
  });
  const matched = (number: number) => ({
    number,
    branch: 'ship-it/19-renamed-title',
    headSha: `sha-${number}`,
    headRepoFullName: 'on-par/software-factory',
  });

  it('falls back to matching the open PR that references the issue in its body', async () => {
    const octokit = pullsList(async () => ({ data: [unrelatedPr(1), matchingPr(42)] }));
    expect(await findOpenPRForIssue(octokit, 'on-par', 'software-factory', 19)).toEqual(matched(42));
    const none = pullsList(async () => ({ data: [{ number: 1, body: 'Closes #7', head: { ref: 'x' } }] }));
    expect(await findOpenPRForIssue(none, 'on-par', 'software-factory', 19)).toBeUndefined();
  });

  it.each([
    { name: 'finds a match beyond the first page', pages: [100, 30], match: true, called: [1, 2] },
    { name: 'returns undefined when no page matches', pages: [100, 100], match: false, called: [1, 2, 3] },
  ])('paginates the issue-body fallback: $name', async ({ pages, match, called }) => {
    const calledPages: number[] = [];
    const octokit = pullsList(async ({ page }) => {
      calledPages.push(page);
      const size = pages[page - 1] ?? 0;
      const offset = (page - 1) * 100;
      const data = Array.from({ length: size }, (_, i) =>
        match && page === 2 && i === 19 ? matchingPr(999) : unrelatedPr(offset + i + 1),
      );
      return { data };
    });
    const result = await findOpenPRForIssue(octokit, 'on-par', 'software-factory', 19);
    expect(result).toEqual(match ? matched(999) : undefined);
    expect(calledPages).toEqual(called);
  });

  const fakeFactoryConfig = (auto: boolean): any => ({
    merge: { auto, comment: '' },
    ci: { skip: false, comment: '' },
    filing: {
      enabled: true,
      excludeReasons: ['rate_limit', 'usage_cap', 'timeout', 'verify_failed'],
      repeatThreshold: 3,
      maxPerRun: 5,
      maxPerDay: 20,
      selfFixLabel: 'no-auto-merge',
      bugLabels: ['bug'],
      sensitivePaths: ['packages/core/', 'packages/config/', 'packages/cli/', 'scripts/', '.github/'],
    },
  });

  it('bumps the per-issue phase-snapshot heartbeat on every merge-wait poll (#1369)', async () => {
    const core = await import('@on-par/factory-core');
    const root = await tmp.make('wait-for-merge-');
    const runs = join(root, 'runs');
    const file = core.phaseSnapshotFile(runs, core.workKeyFromIssue(21));
    const stamp = '2026-01-01T00:00:00.000Z';
    await core.writePhaseSnapshot(file, { issue: 21, phase: 'ship', updatedAt: stamp, lastActivityAt: stamp });
    const paths: any = { events: join(root, 'events.ndjson'), stop: join(root, 'STOP'), runs };
    let polls = 0;

    await waitForMerge(21, 'ship-it/21-heartbeat', '/repo', 'on-par/software-factory', paths, {
      createOctokit: () => ({}) as any,
      pathExists: () => false,
      checkMerged: async () => ++polls >= 2,
      loadConfig: () => fakeFactoryConfig(false),
      listIssueLabels: async () => [],
      land: async () => ({ branch: 'ship-it/21-heartbeat', prNumber: 1 }),
      emitEvent: () => {},
      sleep: async () => {},
    });

    await vi.waitFor(async () => {
      const after = await core.readPhaseSnapshot(file);
      expect(Date.parse(after?.lastActivityAt ?? '')).toBeGreaterThan(Date.parse(stamp));
      expect(after?.phase).toBe('ship');
    });
  });

  describe('waitForMerge', () => {
    const paths: any = {
      events: '/repo/.factory/events.ndjson',
      stop: '/repo/.factory/STOP',
      config: '/repo/.factory/config.json',
    };
    const octo: any = {};
    const landResult = { branch: 'ship-it/21-self-merge', prNumber: 321 };
    const landArgs = [21, '/repo', 'on-par/software-factory', paths, octo, false, undefined, { enforceRisk: true }];
    const AWAITING = '[factory] #21 awaiting human merge (poll 120s)';
    const GATED = 'auto-merge blocked by no-auto-merge — awaiting human approval';
    const harness = (build: (h: { calls: any[]; stop: () => void }) => Record<string, unknown> = () => ({})) => {
      const calls: any[] = [];
      let stopped = false;
      const stop = () => {
        stopped = true;
      };
      const deps: any = {
        createOctokit: () => octo,
        pathExists: () => stopped,
        checkMerged: async () => false,
        loadConfig: () => fakeFactoryConfig(false),
        land: async () => {
          throw new Error('land should not be called');
        },
        emitEvent: (_f: string, type: string, issue: string | number, msg: string) =>
          calls.push(['event', type, issue, msg]),
        writeLine: (line: string) => calls.push(['writeLine', line]),
        sleep: async (ms: number) => {
          calls.push(['sleep', ms]);
          stop();
        },
        ...build({ calls, stop }),
      };
      const events = (type: string) => calls.filter((c) => c[0] === 'event' && c[1] === type);
      const run = () => waitForMerge(21, 'ship-it/21-self-merge', '/repo', 'on-par/software-factory', paths, deps);
      return { calls, events, run };
    };

    it('self-merges a ready PR when .factory/config.json merge.auto is on and FACTORY_MERGE is unset', async () => {
      const h = harness(({ calls }) => ({
        checkMerged: async (...args: any[]) => (calls.push(['checkMerged', args]), false),
        loadConfig: (configPath: string) => (calls.push(['loadConfig', configPath]), fakeFactoryConfig(true)),
        listIssueLabels: async (...args: any[]) => (calls.push(['listIssueLabels', args]), ['bug']),
        land: async (...args: any[]) => (calls.push(['land', args]), landResult),
      }));
      await h.run();
      expect(h.calls).toEqual([
        ['loadConfig', '/repo/.factory/config.json'],
        ['event', 'await-merge', 21, 'waiting to merge ship-it/21-self-merge'],
        ['checkMerged', [octo, 'on-par', 'software-factory', 'ship-it/21-self-merge']],
        ['listIssueLabels', [octo, 'on-par', 'software-factory', 21]],
        ['land', landArgs],
      ]);
    });

    it.each([
      { name: 'run.merge.auto false beats FACTORY_MERGE=1', runAuto: false, override: undefined, lands: false },
      { name: 'mergeOverrides.auto false beats run.merge.auto true', runAuto: true, override: false, lands: false },
      { name: 'mergeOverrides.auto true beats run.merge.auto false', runAuto: false, override: true, lands: true },
    ])('auto-merge precedence: $name', async ({ runAuto, override, lands }) => {
      vi.stubEnv('FACTORY_MERGE', '1');
      const h = harness(({ calls }) => ({
        loadConfig: () => ({ ...fakeFactoryConfig(!runAuto), run: { merge: { auto: runAuto } } }),
        mergeOverrides: override === undefined ? undefined : { auto: override },
        listIssueLabels: async () => [],
        ...(lands ? { land: async () => (calls.push(['landed']), landResult) } : {}),
      }));
      if (lands) {
        await h.run();
        expect(h.calls).toContainEqual(['landed']);
      } else {
        await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
        expect(h.calls).toContainEqual(['writeLine', AWAITING]);
      }
    });

    it('falls back to the GitHub API for issue labels when no listIssueLabels override is provided', async () => {
      const h = harness(({ calls }) => ({
        createOctokit: () => ({
          ...octo,
          rest: {
            issues: {
              listLabelsOnIssue: async (...args: any[]) => (
                calls.push(['listLabelsOnIssue', args]),
                { data: [{ name: 'bug' }, { name: 'priority' }] }
              ),
            },
          },
        }),
        loadConfig: () => fakeFactoryConfig(true),
        land: async (...args: any[]) => (calls.push(['land', args.slice(0, 4)]), landResult),
        emitEvent: () => {},
        sleep: async () => Promise.reject(new Error('sleep should not be called')),
      }));
      await h.run();
      expect(h.calls).toEqual([
        ['listLabelsOnIssue', [{ owner: 'on-par', repo: 'software-factory', issue_number: 21 }]],
        ['land', landArgs.slice(0, 4)],
      ]);
    });

    it.each([
      { name: 'the no-auto-merge label', labels: async () => ['bug', 'no-auto-merge'], warn: false },
      { name: 'a failed label check (fail-safe)', labels: async () => Promise.reject(new Error('x')), warn: true },
    ])('gates auto-merge behind $name and keeps polling', async ({ labels, warn }) => {
      const h = harness(() => ({ loadConfig: () => fakeFactoryConfig(true), listIssueLabels: labels }));
      await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
      expect(h.calls).toContainEqual(['event', 'merge-gated', 21, GATED]);
      expect(h.calls).toContainEqual([
        'writeLine',
        '[factory] #21 auto-merge gated (no-auto-merge); awaiting human merge (poll 120s)',
      ]);
      expect(h.calls).toContainEqual(['sleep', 120_000]);
      expect(h.events('warn').map((e) => e[3])).toEqual(warn ? [expect.stringContaining('label check failed')] : []);
    });

    it('propagates an AwaitingReviewError from land unchanged instead of swallowing it', async () => {
      const awaitingReviewError = new AwaitingReviewError('PR #101 awaiting review', 101);
      const h = harness(() => ({
        loadConfig: () => fakeFactoryConfig(true),
        listIssueLabels: async () => ['bug'],
        land: async () => Promise.reject(awaitingReviewError),
        sleep: async () => Promise.reject(new Error('sleep should not be called')),
      }));
      await expect(h.run()).rejects.toBe(awaitingReviewError);
      expect(h.calls).toEqual([['event', 'await-merge', 21, 'waiting to merge ship-it/21-self-merge']]);
    });

    it('returns immediately and logs a landed event once checkMerged reports the PR merged', async () => {
      const h = harness(() => ({
        checkMerged: async () => true,
        cleanupMerged: async () => {},
        sleep: async () => Promise.reject(new Error('sleep should not be called')),
      }));
      await h.run();
      expect(h.calls).toEqual([
        ['event', 'await-merge', 21, 'waiting to merge ship-it/21-self-merge'],
        ['event', 'landed', 21, 'PR merged'],
      ]);
    });

    it('defaults to review mode and polls without merging', async () => {
      const h = harness(({ calls }) => ({ checkMerged: async () => (calls.push(['checkMerged']), false) }));
      await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
      expect(h.calls).toEqual([
        ['event', 'await-merge', 21, 'waiting to merge ship-it/21-self-merge'],
        ['checkMerged'],
        ['writeLine', AWAITING],
        ['sleep', 120_000],
      ]);
    });

    it('records a failed merged-state check as a warn event and keeps polling instead of crashing', async () => {
      const h = harness(() => ({ checkMerged: async () => Promise.reject(new Error('rate limited')) }));
      await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
      const [warn] = h.events('warn');
      expect(warn[2]).toBe(21);
      expect(warn[3]).toContain('merged-state check failed');
      expect(warn[3]).toContain('rate limited');
      expect(h.calls).toContainEqual(['writeLine', AWAITING]);
      expect(h.calls).toContainEqual(['sleep', 120_000]);
    });

    it('does not escalate a transient merged-state failure that recovers on the next poll', async () => {
      let attempt = 0;
      const h = harness(() => ({
        pathExists: () => false,
        checkMerged: async () => {
          if (++attempt === 1) throw new Error('rate limited');
          return true;
        },
        sleep: async () => {},
      }));
      await h.run();
      expect(h.events('warn')).toHaveLength(1);
      expect(h.events('escalate')).toEqual([]);
      expect(h.calls).toContainEqual(['event', 'landed', 21, 'PR merged']);
    });

    it('resets the failure streak on any successful merged-state check so it never escalates', async () => {
      const totalAttempts = 2 * MERGE_CHECK_MAX_CONSECUTIVE_FAILURES + 5;
      let attempt = 0;
      const h = harness(({ stop }) => ({
        checkMerged: async () => {
          if (++attempt >= totalAttempts) stop();
          if (attempt % 2 === 0) throw new Error('blip');
          return false;
        },
        sleep: async () => {},
      }));
      await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
      expect(h.events('escalate')).toEqual([]);
    });

    it.each([
      { name: 'consecutive failures reach the streak threshold', budget: false },
      { name: 'the wall-clock failure budget is spent under the streak threshold', budget: true },
    ])('parks the lane once $name', async ({ budget }) => {
      let checks = 0;
      let nowCalls = 0;
      const h = harness(() => ({
        pathExists: () => false,
        checkMerged: async () => (checks++, Promise.reject(new Error('boom'))),
        sleep: async () => {},
        ...(budget ? { now: () => (nowCalls++ === 0 ? 0 : MERGE_CHECK_FAILURE_BUDGET_MS) } : {}),
      }));
      await expect(h.run()).rejects.toMatchObject({ reason: 'escalate' });
      if (budget) expect(checks).toBeLessThan(MERGE_CHECK_MAX_CONSECUTIVE_FAILURES);
      else expect(checks).toBe(MERGE_CHECK_MAX_CONSECUTIVE_FAILURES);
      const escalations = h.events('escalate');
      expect(escalations).toHaveLength(1);
      expect(escalations[0][3]).toContain('boom');
      expect(escalations[0][3]).toContain('ship-it/21-self-merge');
    });

    it.each([
      httpError('Bad credentials', { status: 401 }),
      httpError('Resource not accessible by integration', { status: 403 }),
    ])('parks the lane immediately on a permanent $status after warning', async (failure) => {
      let checks = 0;
      const h = harness(() => ({
        pathExists: () => false,
        checkMerged: async () => (checks++, Promise.reject(failure)),
        sleep: async () => {},
      }));
      await expect(h.run()).rejects.toMatchObject({ reason: 'escalate' });
      expect(checks).toBe(1);
      expect(h.events('escalate')).toEqual([['event', 'escalate', 21, expect.stringContaining(failure.message)]]);
      const types = h.calls.map((c) => c[1]);
      expect(types.indexOf('warn')).toBeGreaterThanOrEqual(0);
      expect(types.indexOf('warn')).toBeLessThan(types.indexOf('escalate'));
    });

    it.each([
      httpError('API rate limit exceeded', { status: 403 }),
      httpError('access denied', { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } }),
    ])('treats a rate-limited 403 ($message) as transient and keeps polling', async (failure) => {
      const h = harness(({ stop }) => ({
        checkMerged: async () => (stop(), Promise.reject(failure)),
        sleep: async () => {},
      }));
      await expect(h.run()).rejects.toBeInstanceOf(AwaitMergeStoppedError);
      expect(h.events('escalate')).toEqual([]);
    });
  });

  it.each([
    [httpError('x', { status: 401 }), true],
    [httpError('x', { status: 403 }), true],
    [httpError('API rate limit exceeded', { status: 403 }), false],
    [httpError('x', { status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } }), false],
    [httpError('x', { status: 403, response: { headers: { 'retry-after': '30' } } }), false],
    [httpError('x', { status: 500 }), false],
    [new Error('network'), false],
    [undefined, false],
    [null, false],
  ])('isPermanentMergeCheckError(%o) is %s', (error, expected) => {
    expect(isPermanentMergeCheckError(error)).toBe(expected);
  });

  describe('squashMergeAndDelete', () => {
    const setup = (deleteRef: (args: any) => Promise<unknown> = async () => {}) => {
      const calls: any[] = [];
      const octokit: any = {
        rest: {
          pulls: {
            get: async () => ({ data: { base: { ref: 'main' } } }),
            merge: async (args: any) => calls.push(['merge', args]),
          },
          git: { deleteRef: async (args: any) => (calls.push(['deleteRef', args]), deleteRef(args)) },
        },
      };
      const run = async (command: string) => {
        calls.push(['run', command]);
      };
      const merge = (opts?: any) =>
        squashMergeAndDelete(octokit, 'on-par', 'software-factory', 'ship-it/19-land', 123, opts);
      return { calls, run, merge };
    };
    const mergeArgs = { owner: 'on-par', repo: 'software-factory', pull_number: 123, merge_method: 'squash' };
    const ghMerge = "gh pr merge 123 --repo 'on-par/software-factory' --admin --squash --delete-branch";

    it('squash-merges a PR and deletes its branch', async () => {
      const { calls, merge } = setup();
      await merge();
      expect(calls).toEqual([
        ['merge', mergeArgs],
        ['deleteRef', { owner: 'on-par', repo: 'software-factory', ref: 'heads/ship-it/19-land' }],
      ]);
    });

    it('uses the GitHub admin override when admin merge is enabled', async () => {
      const { calls, run, merge } = setup();
      await merge({ admin: true, run });
      expect(calls).toEqual([['run', ghMerge]]);
    });

    it('does not throw when deleting the merged branch fails', async () => {
      const { merge } = setup(async () => Promise.reject(new Error('not found')));
      await expect(merge()).resolves.toBeUndefined();
    });

    it('pins both merge paths to the verified head SHA when one is given', async () => {
      const { calls, run, merge } = setup();
      await merge({ sha: 'abc123' });
      await merge({ admin: true, run, sha: 'abc123' });
      expect(calls.filter((c) => c[0] !== 'deleteRef')).toEqual([
        ['merge', { ...mergeArgs, sha: 'abc123' }],
        ['run', `${ghMerge} --match-head-commit 'abc123'`],
      ]);
    });
  });

  it('recognizes a head-moved merge refusal from the REST API and from gh', () => {
    expect(isHeadModifiedMergeError(httpError('Conflict', { status: 409 }))).toBe(true);
    const ghStderr = 'GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)';
    expect(isHeadModifiedMergeError(httpError('Command failed: gh pr merge', { stderr: ghStderr }))).toBe(true);
    expect(isHeadModifiedMergeError(httpError('Base branch was modified', { status: 405 }))).toBe(false);
    expect(isHeadModifiedMergeError(new Error('Pull Request is still a draft'))).toBe(false);
  });

  const prState = (mergeStateStatus: string, extra: Record<string, unknown> = {}) => ({
    repository: { pullRequest: { id: 'PR_1', isDraft: false, mergeStateStatus, ...extra } },
  });
  const isQuery = (query: string) => query.trimStart().startsWith('query');
  const checkRuns = (conclusion: string) => async () => ({
    data: { check_runs: [{ status: 'completed', conclusion }] },
  });
  const landOctokit = (o: {
    calls?: any[];
    gets?: any[];
    graphql?: (query: string, vars: any) => Promise<unknown>;
    merge?: (args: any) => Promise<unknown>;
    behind?: boolean;
    checks?: string;
  }): any => {
    const calls = o.calls ?? [];
    return {
      graphql: o.graphql ?? (async () => prState('CLEAN')),
      rest: {
        pulls: {
          get: async (args: any) => {
            o.gets?.push(['get', args.pull_number]);
            return { data: { head: { sha: 'abc123' }, base: { ref: 'main' } } };
          },
          merge: o.merge ?? (async (args: any) => calls.push(['merge', args])),
        },
        ...(o.behind ? { repos: { compareCommitsWithBasehead: async () => ({ data: { behind_by: 0 } }) } } : {}),
        git: { deleteRef: async (args: any) => calls.push(['deleteRef', args]) },
        ...(o.checks ? { checks: { listForRef: checkRuns(o.checks) } } : {}),
      },
    };
  };
  const landBase = {
    owner: 'on-par',
    repoName: 'software-factory',
    ghRepo: 'on-par/software-factory',
    repoRoot: '/repo',
    issue: 20,
    branch: 'ship-it/20-x',
    worktree: '/repo-factory-20',
    prNumber: 123,
    log: () => {},
    run: async () => {},
    pathExists: () => true,
    sleep: async () => Promise.reject(new Error('sleep should not be called')),
  };
  const land = (opts: Record<string, unknown>) => landOpenPullRequest({ ...landBase, ...opts } as any);
  const logTo =
    (calls: any[]) =>
    (type: string, msg: string): void => {
      calls.push(['log', type, msg]);
    };
  const syncRun =
    (on: (command: string) => unknown = () => undefined) =>
    async (command: string) => {
      if (command === 'git status --porcelain -z' || command.startsWith('git diff --diff-filter=A'))
        return { stdout: '' };
      if (command.startsWith('git rev-parse --git-path')) return { stdout: '.git/operation' };
      if (command.startsWith('test -e')) return { stdout: 'no' };
      if (command === 'git rev-parse --verify HEAD' || command.startsWith('git merge-base')) {
        return { stdout: 'a'.repeat(40) };
      }
      return on(command) ?? { stdout: '' };
    };
  const tracingLock =
    (trace: string[]) =>
    async <T>(fn: () => Promise<T>): Promise<T> => {
      trace.push('lock:acquire');
      try {
        return await fn();
      } finally {
        trace.push('lock:release');
      }
    };

  describe('landOpenPullRequest head-SHA pinning', () => {
    const pinned = (calls: any[], merge?: (args: any) => Promise<unknown>) =>
      landOctokit({
        calls,
        gets: calls,
        behind: true,
        merge: merge ?? (async (args) => calls.push(['merge', args.sha])),
      });

    it('watches CI on the PR head SHA, not the branch ref, and merges that SHA', async () => {
      const calls: any[] = [];
      await land({
        octokit: pinned(calls),
        watch: async (opts: any) => (calls.push(['watch', opts.ref]), 'success'),
      });
      const get = ['get', 123];
      expect(calls).toEqual([get, get, ['watch', 'abc123'], get, get, get, ['merge', 'abc123']]);
    });

    const infraOctokit = (calls: any[], sha: string) => {
      const octokit = pinned(calls);
      octokit.rest.checks = {
        listForRef: async () => ({
          data: { check_runs: [{ id: 9, head_sha: sha, status: 'completed', conclusion: 'failure' }] },
        }),
      };
      octokit.rest.actions = {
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
      return octokit;
    };
    const landInfra = async (sha: string, outcomes: readonly string[]) => {
      vi.useFakeTimers();
      try {
        const calls: any[] = [];
        let watchCalls = 0;
        const landed = land({
          octokit: infraOctokit(calls, sha),
          log: logTo(calls),
          watch: async () => outcomes[watchCalls++],
          rerun: async (argv: string[]) => (calls.push(['rerun', [...argv]]), { ok: true }),
        }).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        return { err: await landed, calls, logTypes: calls.filter((c) => c[0] === 'log').map((c) => c[1]) };
      } finally {
        vi.useRealTimers();
      }
    };

    it('logs ci-rescued and merges when an infra failure reruns green', async () => {
      const { err, calls, logTypes } = await landInfra('abc123', ['failure', 'success']);
      expect(err).toBeUndefined();
      expect(calls.filter((c) => c[0] === 'rerun')).toEqual([
        ['rerun', ['gh', 'run', 'rerun', '7', '--failed', '--repo', 'on-par/software-factory']],
      ]);
      expect(logTypes).toContain('ci-rescued');
      expect(calls).toContainEqual(['merge', 'abc123']);
    });

    it('parks as ci-infra and logs ci-rescue-failed when the infra rerun also fails', async () => {
      const { err, calls, logTypes } = await landInfra('infra-sha-2366', ['failure', 'failure']);
      expect(err).toBeInstanceOf(CiInfraError);
      expect(err).toBeInstanceOf(CiFailedError);
      expect(parkReasonFor(err)).toBe('ci-infra');
      expect(calls.filter((c) => c[0] === 'rerun')).toHaveLength(1);
      expect(logTypes).toEqual(expect.arrayContaining(['ci-rescue-failed', 'ci-infra']));
      expect(logTypes).not.toContain('ci-failed');
      expect(calls.some((c) => c[0] === 'merge')).toBe(false);
    });

    it('surfaces a 409 head-moved merge refusal as CI-unverified without retrying', async () => {
      const calls: any[] = [];
      let mergeCalls = 0;
      const octokit = pinned(calls, async () => {
        mergeCalls++;
        throw httpError('Head branch was modified. Review and try the merge again.', { status: 409 });
      });
      const err = await land({ octokit, log: logTo(calls), watch: async () => 'success' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CiUnverifiedError);
      expect(mergeCalls).toBe(1);
      expect(calls).toContainEqual([
        'log',
        'ci-failed',
        'PR #123 head moved past CI-verified commit abc123 — refusing to merge an unverified head',
      ]);
    });

    it('still merges unpinned when the CI watch is skipped, with and without admin', async () => {
      const calls: any[] = [];
      await land({
        octokit: pinned(calls),
        run: async (c: string) => calls.push(['run', c]),
        skipCI: true,
        adminMerge: true,
      });
      const runs = calls.filter((c) => c[0] === 'run');
      expect(runs).toHaveLength(1);
      expect(runs[0][1]).toContain('--admin');
      expect(runs[0][1]).not.toContain('--match-head-commit');

      const plain: any[] = [];
      await land({ octokit: pinned(plain), skipCI: true });
      expect(plain.filter((c) => c[0] === 'merge')).toEqual([['merge', undefined]]);
    });
  });

  it('reads the pull request land state and marks a PR ready by node id', async () => {
    const calls: any[] = [];
    const octokit: any = {
      graphql: async (query: string, vars: any) => (calls.push({ query, vars }), prState('DIRTY')),
    };
    await expect(getPullRequestLandState(octokit, 'on-par', 'software-factory', 123)).resolves.toEqual({
      id: 'PR_1',
      isDraft: false,
      mergeStateStatus: 'DIRTY',
    });
    expect(calls[0].vars).toEqual({ owner: 'on-par', repo: 'software-factory', number: 123 });
    expect(calls[0].query).toContain('isDraft');
    expect(calls[0].query).toContain('mergeStateStatus');

    await markPullRequestReady(octokit, 'PR_1');
    expect(calls[1].vars).toEqual({ id: 'PR_1' });
    expect(calls[1].query).toContain('markPullRequestReadyForReview');
  });

  it.each([
    {
      name: 'the CI watch throws',
      watch: async () => Promise.reject(new Error('api down')),
      error: CiUnverifiedError,
      log: ['CI watch', 'api down'],
    },
    { name: 'the CI watch times out', watch: async () => 'timeout', error: CiUnverifiedError, log: [] },
    {
      name: 'the CI watch times out under adminMerge',
      watch: async () => 'timeout',
      admin: true,
      error: CiUnverifiedError,
      log: [],
    },
    {
      name: 'CI ends in failure (owner/example-app#707)',
      checks: 'failure',
      error: CiFailedError,
      log: ['refusing to merge'],
    },
    { name: 'CI ends in failure under adminMerge', checks: 'failure', admin: true, error: CiFailedError, log: [] },
  ])('fails closed and never merges when $name', async ({ watch, checks, admin, error, log }) => {
    const calls: any[] = [];
    await expect(
      land({
        octokit: landOctokit({ calls, checks }),
        log: logTo(calls),
        run: async (command: string) => calls.push(['run', command]),
        adminMerge: admin,
        ...(watch ? { watch } : {}),
      }),
    ).rejects.toThrow(error);
    const failLogs = calls.filter((c) => c[0] === 'log' && c[1] === 'ci-failed');
    expect(failLogs.length).toBeGreaterThan(0);
    for (const part of log) expect(failLogs[0][2]).toContain(part);
    expect(calls.some((c) => c[0] === 'merge' || c[0] === 'deleteRef')).toBe(false);
    expect(calls.some((c) => c[0] === 'run' && c[1].includes('--admin'))).toBe(false);
  });

  it('logs a warn when the ready-for-review flip fails but still merges', async () => {
    const calls: any[] = [];
    const graphql = async (query: string) => {
      if (isQuery(query)) return prState('BLOCKED', { isDraft: true });
      throw new Error('flip failed');
    };
    await land({
      octokit: landOctokit({ calls, graphql, behind: true, checks: 'success' }),
      log: logTo(calls),
      watch: async () => 'success',
    });
    expect(calls.find((c) => c[0] === 'log' && c[1] === 'warn')[2]).toContain('ready-for-review flip failed');
    expect(calls).toContainEqual([
      'merge',
      { owner: 'on-par', repo: 'software-factory', pull_number: 123, merge_method: 'squash', sha: 'abc123' },
    ]);
  });

  it('aborts a merge conflict, logs the paths, and skips merge when sync fails', async () => {
    const calls: any[] = [];
    const run = syncRun((command) => {
      calls.push(['run', command]);
      if (command === 'git merge --no-edit origin/main') throw new Error('conflict');
      if (command === 'git diff --name-only --diff-filter=U -z') return { stdout: 'source.ts\0' };
      return undefined;
    });
    await expect(
      land({
        octokit: landOctokit({ calls, graphql: async () => prState('DIRTY'), checks: 'success' }),
        branch: 'ship-it/20-dirty',
        log: logTo(calls),
        run,
        watch: async () => 'success',
      }),
    ).rejects.toBeInstanceOf(LandConflictError);
    expect(calls.some((call) => call[1] === 'git merge --abort')).toBe(true);
    expect(calls.some((call) => call[1] === "git push origin 'ship-it/20-dirty'")).toBe(false);
    expect(calls.at(-1)?.[1]).toBe('conflict');
    expect(calls.at(-1)?.[2]).toContain('source.ts');
  });

  it('logs conflict and skips merge when a DIRTY PR worktree is gone', async () => {
    const calls: any[] = [];
    await expect(
      land({
        octokit: landOctokit({ calls, graphql: async () => prState('DIRTY'), checks: 'success' }),
        branch: 'ship-it/20-dirty',
        log: logTo(calls),
        run: async (command: string) => calls.push(['run', command]),
        pathExists: () => false,
        watch: async () => 'success',
      }),
    ).rejects.toBeInstanceOf(LandConflictError);
    expect(calls).toEqual([
      ['log', 'pr_refresh', 'PR #123 refreshed: mergeStateStatus=DIRTY action=merge-main reason=dirty round=1/2'],
      ['log', 'conflict', 'PR #123 DIRTY on ship-it/20-dirty and worktree gone'],
    ]);
  });

  it('re-issues the ready flip when the PR is still a draft, then merges', async () => {
    const calls: any[] = [];
    const sleeps: number[] = [];
    const graphql = async (query: string, vars: any) => {
      if (isQuery(query)) return prState('BLOCKED', { isDraft: true });
      calls.push(['mutation', query.includes('markPullRequestReadyForReview') ? vars : query]);
      return { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } };
    };
    await land({
      octokit: landOctokit({ calls, graphql, checks: 'success' }),
      sleep: async (ms: number) => sleeps.push(ms),
      watch: async () => 'success',
    });
    expect(calls.findIndex((c) => c[0] === 'mutation')).toBeLessThan(calls.findIndex((c) => c[0] === 'merge'));
    expect(calls).toContainEqual(['mutation', { id: 'PR_1' }]);
    expect(sleeps).toEqual([]);
  });

  const retryLand = async (o: { states: () => unknown; fails: number; error?: Error; mutations?: unknown[] }) => {
    const sleeps: number[] = [];
    let mergeCalls = 0;
    const graphql = async (query: string, vars: any) => {
      if (isQuery(query)) return o.states();
      o.mutations?.push(query.includes('markPullRequestReadyForReview') ? vars : query);
      return { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } };
    };
    const merge = async () => {
      if (++mergeCalls <= o.fails) throw o.error ?? new Error('Pull Request is not mergeable');
    };
    const err = await land({
      octokit: landOctokit({ graphql, merge, checks: 'success' }),
      sleep: async (ms: number) => sleeps.push(ms),
      watch: async () => 'success',
    }).catch((e: unknown) => e);
    return { err, sleeps, mergeCalls };
  };

  it('retries the merge with backoff while the PR is still a draft', async () => {
    const states = [prState('BLOCKED', { isDraft: true }), prState('CLEAN')];
    const mutations: unknown[] = [];
    const result = await retryLand({
      states: () => states.shift(),
      fails: 1,
      error: new Error('Pull Request is still a draft'),
      mutations,
    });
    expect(result).toEqual({ err: undefined, sleeps: [5000], mergeCalls: 2 });
    expect(mutations).toEqual([{ id: 'PR_1' }]);
  });

  it('retries while mergeStateStatus is UNKNOWN without flipping ready', async () => {
    const mutations: unknown[] = [];
    const result = await retryLand({ states: () => prState('UNKNOWN'), fails: 2, mutations });
    expect(result).toEqual({ err: undefined, sleeps: [5000, 10000], mergeCalls: 3 });
    expect(mutations).toEqual([]);
  });

  it('parks only after retries are exhausted', async () => {
    const error = new Error('Pull Request is still a draft');
    const result = await retryLand({ states: () => prState('UNKNOWN'), fails: Infinity, error });
    expect(result).toEqual({ err: error, sleeps: [5000, 10000, 20000, 40000], mergeCalls: 5 });
  });

  it('classifies a review-blocked merge as awaiting-review without retrying', async () => {
    const sleeps: number[] = [];
    const logs: Array<[string, string]> = [];
    let mergeCalls = 0;
    const merge = async () => {
      mergeCalls++;
      throw new Error('At least 1 approving review is required by reviewers with write access.');
    };
    const err = await land({
      octokit: landOctokit({
        graphql: async () => prState('BLOCKED', { reviewDecision: 'REVIEW_REQUIRED' }),
        merge,
        checks: 'success',
      }),
      prNumber: 555,
      log: (type: string, msg: string) => logs.push([type, msg]),
      sleep: async (ms: number) => sleeps.push(ms),
      watch: async () => 'success',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AwaitingReviewError);
    expect((err as AwaitingReviewError).prNumber).toBe(555);
    expect(mergeCalls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(logs.some(([type, msg]) => type === 'awaiting-review' && msg.includes('555'))).toBe(true);
  });

  it('releases the lock for the CI watch on the CLEAN path', async () => {
    const trace: string[] = [];
    await land({
      octokit: landOctokit({ merge: async () => trace.push('merge') }),
      watch: async () => (trace.push('watch'), 'success'),
      withLock: tracingLock(trace),
    });
    expect(trace).toEqual(['watch', 'lock:acquire', 'merge', 'lock:release']);
  });

  it('fetches and syncs main under lock before the first watch, then watches outside the lock', async () => {
    const trace: string[] = [];
    let pushed = false;
    const run = syncRun((command) => {
      if (command === 'git fetch origin') trace.push('fetch');
      else if (command === 'git merge --no-edit origin/main') trace.push('merge-main');
      else if (command.startsWith('git push')) {
        pushed = true;
        trace.push('push');
      }
      return undefined;
    });
    await land({
      octokit: landOctokit({
        graphql: async () => prState(pushed ? 'CLEAN' : 'DIRTY'),
        merge: async () => trace.push('merge'),
      }),
      run,
      watch: async () => (trace.push('watch'), 'success'),
      withLock: tracingLock(trace),
    });
    expect(trace).toEqual([
      'lock:acquire',
      'fetch',
      'merge-main',
      'push',
      'lock:release',
      'watch',
      'lock:acquire',
      'merge',
      'lock:release',
    ]);
  });

  it('does not sync when the DIRTY verdict resolves before the lock is acquired', async () => {
    const trace: string[] = [];
    let watchCalls = 0;
    let queryCalls = 0;
    await land({
      octokit: landOctokit({
        graphql: async () => prState(++queryCalls === 1 ? 'DIRTY' : 'CLEAN'),
        merge: async () => trace.push('merge'),
      }),
      run: async () => Promise.reject(new Error('run should not be called')),
      watch: async () => (watchCalls++, 'success'),
      withLock: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    });
    expect(trace).toEqual(['merge']);
    expect(watchCalls).toBe(1);
  });

  it('sleeps outside the lock between merge retry attempts', async () => {
    const trace: string[] = [];
    let mergeCalls = 0;
    const merge = async () => {
      trace.push('merge');
      if (++mergeCalls === 1) throw new Error('Pull Request is not mergeable');
    };
    await land({
      octokit: landOctokit({ merge }),
      sleep: async () => trace.push('sleep'),
      watch: async () => 'success',
      withLock: tracingLock(trace),
    });
    expect(trace).toEqual(['lock:acquire', 'merge', 'lock:release', 'sleep', 'lock:acquire', 'merge', 'lock:release']);
  });

  it.each([
    ['At least 1 approving review is required by reviewers with write access.', {}, true],
    ['Pull Request is not mergeable', { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, true],
    ['Pull Request is not mergeable', { mergeStateStatus: 'BLOCKED', reviewDecision: 'APPROVED' }, false],
    ['merge conflict', { mergeStateStatus: 'DIRTY' }, false],
  ])('isReviewRequiredMergeError(%j, %j) is %s', (message, state, expected) => {
    expect(isReviewRequiredMergeError(new Error(message), state)).toBe(expected);
  });

  it.each([
    [new LaneParkError('x', 'escalate'), 'escalate'],
    [new LaneParkError('x', 'fail'), 'fail'],
    [new LandConflictError('x'), 'conflict'],
    [new CiFailedError('x', 707), 'ci-failed'],
    [new CiUnverifiedError('x', 707), 'ci-failed'],
    [Object.assign(new Error('x'), { reason: 'timeout' }), 'timeout'],
    [new Error('x'), 'fail'],
    [new LandFailureError('x', 5), 'fail'],
  ])('parkReasonFor(%o) is %s', (err, reason) => {
    expect(parkReasonFor(err)).toBe(reason);
  });

  it('carries the failure signature and failing checks on LaneParkError when given', () => {
    const err = new LaneParkError('x', 'fail', { failureSignature: 's', failingChecks: ['lint'] });
    expect([err.failureSignature, err.failingChecks]).toEqual(['s', ['lint']]);
    expect(err.outcome).toEqual({ state: 'parked', reason: 'fail', failureSignature: 's', failingChecks: ['lint'] });
    const bare = new LaneParkError('x', 'fail');
    expect([bare.failureSignature, bare.failingChecks]).toEqual([undefined, undefined]);
    expect(bare.outcome).toEqual({ state: 'parked', reason: 'fail' });
  });

  it('parkEvents adds a stuck event for timeouts and only the terminal event otherwise', () => {
    const events = parkEvents(Object.assign(new Error('build timed out after 3600s'), { reason: 'timeout' }));
    expect(events).toEqual([
      { type: 'timeout', msg: 'build timed out after 3600s' },
      {
        type: 'stuck',
        msg: expect.stringMatching(
          /phase timeout.*build timed out after 3600s|build timed out after 3600s.*phase timeout/,
        ),
      },
    ]);
    expect(parkEvents(new LaneParkError('x', 'escalate'))).toEqual([{ type: 'escalate', msg: 'x' }]);
    expect(parkEvents(new Error('boom'))).toEqual([{ type: 'fail', msg: 'boom' }]);
    expect(parkEvents(new LandConflictError('sync conflict'))).toEqual([{ type: 'conflict', msg: 'sync conflict' }]);
    expect(parkEvents('oops')).toEqual([{ type: 'fail', msg: 'oops' }]);
  });

  describe('claim-time declared prerequisites (#3267)', () => {
    const preflight = (prereq: () => Promise<unknown>, over: Record<string, unknown> = {}, number = 3258) =>
      preflightQueuedIssue({ number, labels: [] }, {
        expectedHeadRepoFullName: 'on-par/software-factory',
        getMergedClosingPr: async () => undefined,
        findOpenPR: async () => undefined,
        getLandState: async () => ({ isDraft: false, mergeStateStatus: 'CLEAN' }),
        watch: async () => 'success' as const,
        findSlicePlan: async () => ({ status: 'not-found' as const }),
        getPullState: async () => 'open' as const,
        saveSlicePlan: async () => {},
        autoMergeStack: false,
        stackMode: false,
        getPullReviews: async (): Promise<never> => Promise.reject(new Error('unexpected review lookup')),
        getPullRefs: async () => ({ headRef: 'branch', baseRef: 'main', headSha: 'head' }),
        branchContains: async () => false,
        readIssueBody: async () => `Prerequisite: #${number - 2}`,
        getPrerequisiteState: prereq,
        ...over,
      } as any);

    it('defers a queued issue whose Prerequisite is still open, touching nothing else (#3258 on 10/19)', async () => {
      const touched: string[] = [];
      const untouched = (name: string) => async (): Promise<never> => (
        touched.push(name),
        Promise.reject(new Error(name))
      );
      const deferred: unknown[][] = [];
      const result = await preflight(async () => ({ state: 'open', mergedClosingPr: false }), {
        findSlicePlan: untouched('findSlicePlan'),
        findOpenPR: untouched('findOpenPR'),
        watch: untouched('watch'),
        onDeferred: (...args: unknown[]) => deferred.push(args),
      });
      expect(result).toEqual({ kind: 'defer' });
      expect(deferred).toEqual([[3258, 'waiting for prerequisites: #3256', 'open-prerequisites']]);
      expect(touched).toEqual([]);
    });

    it.each([
      { name: 'closes with a merged PR', state: { state: 'closed', mergedClosingPr: true }, number: 3258 },
      {
        name: 'closes completed via merged children',
        state: { state: 'closed', mergedClosingPr: false, mergedViaChildren: true },
        number: 3641,
      },
    ])('claims through preflight after a prerequisite $name', async ({ state, number }) => {
      await expect(preflight(async () => state, {}, number)).resolves.toEqual({ kind: 'build' });
    });

    it('parks a closed unmerged prerequisite with its exact reason', async () => {
      await expect(preflight(async () => ({ state: 'closed', mergedClosingPr: false }))).resolves.toEqual({
        kind: 'park',
        reason: 'prerequisite #3256 closed unmerged',
      });
    });

    it('defers prerequisite lookup failures without claiming or parking', async () => {
      const deferred: unknown[][] = [];
      const result = await preflight(async () => Promise.reject(new Error('rate limited')), {
        onDeferred: (...args: unknown[]) => deferred.push(args),
      });
      expect(result).toEqual({ kind: 'defer' });
      expect(deferred).toEqual([[3258, expect.stringContaining('rate limited')]]);
    });
  });

  describe('sweepBetweenLaneIssues (#1757)', () => {
    let dir: string;
    let lanePaths: any;
    const idleReport = {
      removed: [],
      kept: 3,
      dryRun: false,
      issueNotFound: [],
      issueUnverifiable: [],
      noActiveClaim: [],
      held: [],
    };
    const emitted: unknown[][] = [];
    const swept: unknown[] = [];
    const sweepWith = (autoGcOnRun: boolean, sweep: (...a: unknown[]) => Promise<unknown> = async () => idleReport) =>
      sweepBetweenLaneIssues(7, 'app', dir, 'o/r', lanePaths, {
        loadConfig: () => ({ worktree: { autoGcOnRun, gcTtlDays: 7 } }) as any,
        sweep: (async (...a: unknown[]) => (swept.push(a), sweep(...a))) as any,
        emitEvent: ((...args: unknown[]) => emitted.push(args)) as any,
        octokit: () => undefined as any,
      });
    const ofType = (type: string) => emitted.filter((c) => c[1] === type);

    beforeEach(async () => {
      emitted.length = swept.length = 0;
      dir = await tmp.make('sweep-between-');
      lanePaths = {
        events: join(dir, 'events.ndjson'),
        config: join(dir, 'config.yaml'),
        mergeLock: join(dir, 'merge.lock'),
        gitLock: join(dir, 'git.lock'),
      };
    });

    it('does nothing when worktree.autoGcOnRun is false', async () => {
      expect(await sweepWith(false)).toBe('disabled');
      expect(swept).toEqual([]);
      expect(emitted).toEqual([]);
    });

    it('skips without stealing when another lane holds the land lock', async () => {
      await mkdir(lanePaths.mergeLock, { recursive: true });
      await writeFile(join(lanePaths.mergeLock, 'pid'), String(process.pid));
      expect(await sweepWith(true)).toBe('land-in-progress');
      expect(swept).toEqual([]);
      expect(ofType('worktree-gc')).toHaveLength(0);
      expect(existsSync(lanePaths.mergeLock)).toBe(true);
    });

    it('stays quiet when nothing was removed and releases both locks', async () => {
      expect(await sweepWith(true)).toBe('swept');
      expect(ofType('worktree-gc')).toHaveLength(0);
      expect(existsSync(lanePaths.mergeLock)).toBe(false);
      expect(existsSync(lanePaths.gitLock)).toBe(false);
    });

    it('logs one worktree-gc event when it removed something', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const removed = [
          {
            path: '/wt/1',
            branch: 'ship-it/1-x',
            ageDays: 9,
            reason: 'issue-closed',
            scrubbedFiles: [],
            branchDeleted: true,
          },
        ];
        expect(await sweepWith(true, async () => ({ ...idleReport, removed }))).toBe('swept');
        expect(ofType('worktree-gc')).toEqual([
          [
            lanePaths.events,
            'worktree-gc',
            7,
            expect.stringMatching(/removed 1 stale worktree\(s\), kept/),
            { lane: 'app' },
          ],
        ]);
      } finally {
        log.mockRestore();
      }
    });

    it('never throws: a failing sweep becomes a warn event', async () => {
      expect(await sweepWith(true, async () => Promise.reject(new Error('boom')))).toBe('failed');
      const warns = ofType('warn');
      expect(warns).toHaveLength(1);
      expect(warns[0][3]).toContain('mid-run worktree gc failed: boom');
    });
  });

  describe('tuiQueueReader (#1362)', () => {
    const base = { queueFile: '/nowhere/queue', queueProposedFile: '/nowhere/queue.proposed', repo: 'o/r' };
    const { octokit: fake } = fakeOctokit({
      paginate: async (fn: any, args: any) => (await fn(args)).data,
      'issues.listForRepo': async () => ({
        data: [{ number: 5, title: 'Five', labels: ['factory:queued', 'factory:lane:ops', 'factory:order:1'] }],
      }),
    });
    const recorders = (source: () => string | undefined) => {
      let tokenReads = 0;
      const builtWith: string[] = [];
      const token = () => (tokenReads++, source());
      return { builtWith, token, reads: () => tokenReads, octokit: (t: string) => builtWith.push(t) && fake };
    };

    it('--local-queue reads the file and never resolves a token or builds octokit', async () => {
      const { token, octokit, builtWith, reads } = recorders(() => 'ghp_x');
      const reader = tuiQueueReader({ ...base, localQueue: true, token, octokit });
      expect(reader.source).toBe('local file');
      expect(await reader.read()).toEqual({ entries: [] });
      expect(reads()).toBe(0);
      expect(builtWith).toEqual([]);
    });

    it('GitHub path resolves the token up front and builds octokit exactly once across reads', async () => {
      const { token, octokit, builtWith, reads } = recorders(() => 'ghp_x');
      const reader = tuiQueueReader({ ...base, localQueue: false, token, octokit });
      expect(reads()).toBe(1);
      const first = await reader.read();
      await reader.read();
      expect(first.entries).toEqual([{ lane: 'ops', issue: 5, title: 'Five', status: 'queued' }]);
      expect(builtWith).toEqual(['ghp_x']);
      expect(reads()).toBe(1);
    });

    it('with no token at startup, reports it per read and recovers once a token appears', async () => {
      let current: string | undefined = undefined;
      const { token, octokit, builtWith } = recorders(() => current);
      const reader = tuiQueueReader({ ...base, localQueue: false, token, octokit });
      expect(reader.pollMs).toBe(30_000);
      expect(await reader.read()).toEqual({ entries: [], error: 'no GitHub token — run `gh auth login`' });
      expect(builtWith).toEqual([]);
      current = 'ghp_late';
      expect((await reader.read()).entries).toHaveLength(1);
      await reader.read();
      expect(builtWith).toEqual(['ghp_late']);
    });

    it('with no detected repo, never touches the token and reports why', async () => {
      const { token, reads } = recorders(() => 'ghp_x');
      const reader = tuiQueueReader({ ...base, repo: undefined, localQueue: false, token });
      expect(reader.pollMs).toBe(30_000);
      expect(await reader.read()).toEqual({
        entries: [],
        error: 'repo detection failed — run inside a GitHub-backed checkout',
      });
      expect(reads()).toBe(0);
    });
  });

  const fakeQueue = (over: Partial<QueueBackend> = {}): QueueBackend => ({
    claimNext: async () => null,
    release: async () => {},
    heartbeat: async () => true,
    list: async () => [],
    lanes: async () => [],
    reap: async () => [],
    pollBlockedParks: async () => [],
    ...over,
  });
  const unused = () => {
    throw new Error('should not be called');
  };

  describe('planRunLanes', () => {
    it('local mode groups queue file entries by lane without invoking the GitHub queue factory', async () => {
      const result = await planRunLanes({
        localQueue: true,
        readLocalQueue: () => 'app 5\napp 6\ninfra 7\n',
        queue: unused,
      });
      expect(result.diagnostics).toEqual([]);
      expect(result.lanes).toEqual([
        { lane: 'app', issues: [5, 6], deps: {} },
        { lane: 'infra', issues: [7], deps: {} },
      ]);
    });

    it('local mode throws CliExitError(2) when the queue file does not exist', async () => {
      await expect(planRunLanes({ localQueue: true, readLocalQueue: () => null, queue: unused })).rejects.toMatchObject(
        {
          message: expect.stringContaining('queue empty'),
          code: 2,
        },
      );
    });

    it('local mode returns diagnostics for malformed lines while keeping the good entries', async () => {
      const result = await planRunLanes({
        localQueue: true,
        readLocalQueue: () => 'app 5\nnot-a-valid-line\n',
        queue: unused,
      });
      expect(result.diagnostics.length).toBeGreaterThan(0);
      expect(result.lanes).toEqual([{ lane: 'app', issues: [5], deps: {} }]);
    });

    it('GitHub mode plans one lane per QueueBackend lane, wired to that lane', async () => {
      const calls: any[] = [];
      const queue = fakeQueue({
        claimNext: async (lane) => (
          calls.push(['claimNext', lane]),
          { key: toWorkKey('42'), decision: { kind: 'build' } }
        ),
        release: async (issue, outcome) => {
          calls.push(['release', issue, outcome]);
        },
        lanes: async () => ['app', 'infra'],
      });
      const result = await planRunLanes({ localQueue: false, readLocalQueue: unused, queue: () => queue });
      expect(result.diagnostics).toEqual([]);
      expect(result.lanes.map((l) => ({ lane: l.lane, issues: l.issues }))).toEqual([
        { lane: 'app', issues: [] },
        { lane: 'infra', issues: [] },
      ]);
      await result.lanes[0].deps.claimNext!();
      await result.lanes[0].deps.releaseIssue!(9, 'parked');
      expect(calls).toEqual([
        ['claimNext', 'app'],
        ['release', '9', 'parked'],
      ]);
    });

    it('GitHub mode returns no lanes when nothing is queued', async () => {
      const result = await planRunLanes({ localQueue: false, readLocalQueue: unused, queue: () => fakeQueue() });
      expect(result).toEqual({ lanes: [], diagnostics: [] });
    });
  });

  it('laneQueueDeps maps a QueueBackend claim key to the lane issue and back', async () => {
    const calls: any[] = [];
    const deps = laneQueueDeps(
      fakeQueue({
        claimNext: async (lane) => (
          calls.push(['claimNext', lane]),
          { key: toWorkKey('3'), decision: { kind: 'build' } }
        ),
        release: async (issue, outcome) => {
          calls.push(['release', issue, outcome]);
        },
        heartbeat: async (issue) => (calls.push(['heartbeat', issue]), true),
        list: async (lane) => (calls.push(['list', lane]), [toWorkKey('4'), toWorkKey('5')]),
      }),
      'app',
    );
    expect(await deps.claimNext!()).toEqual({ issue: 3, decision: { kind: 'build' } });
    await deps.releaseIssue!(3, 'done');
    expect(await deps.heartbeat!(3)).toBe(true);
    expect(await deps.countRemaining!()).toBe(2);
    expect(calls).toEqual([
      ['claimNext', 'app'],
      ['release', '3', 'done'],
      ['heartbeat', '3'],
      ['list', 'app'],
    ]);
  });

  describe('formatDoctorReport', () => {
    const diag = (model: string, provider: string, tiers: string[], reachable: boolean, reason: string, extra = {}) =>
      ({ model, provider, tiers, reachable, experimental: false, reason, ...extra }) as ModelDiagnosis;
    const diagnoses = [
      diag('claude-opus-4-8', 'anthropic', ['boss'], true, 'ok (claude CLI)'),
      diag('gpt-5.1-codex', 'openai', ['worker'], false, 'codex CLI not found on PATH'),
    ];
    const lineFor = (report: string, model: string) => report.split('\n').find((l) => l.includes(model))!;

    it('renders one line per diagnosis with status icon, model, provider, tiers, and reason', () => {
      const report = formatDoctorReport(diagnoses);
      expect(report).toContain('== Model Doctor ==');
      const opus = lineFor(report, 'claude-opus-4-8');
      for (const part of ['✅', 'provider=anthropic', 'tier=boss', 'ok (claude CLI)']) expect(opus).toContain(part);
      const codex = lineFor(report, 'gpt-5.1-codex');
      for (const part of ['❌', 'provider=openai', 'tier=worker', 'codex CLI not found on PATH']) {
        expect(codex).toContain(part);
      }
      expect(report).not.toContain('repo-defined');
    });

    it('appends [repo-defined] only to rows whose model is in the repo-defined set', () => {
      const report = formatDoctorReport(diagnoses, new Set(['gpt-5.1-codex']));
      expect(lineFor(report, 'gpt-5.1-codex')).toContain('[repo-defined]');
      expect(lineFor(report, 'claude-opus-4-8')).not.toContain('[repo-defined]');
      expect(repoDefinedTag('a', new Set(['b']))).toBe('');
      expect(repoDefinedTag('a', new Set(['a']))).toContain('[repo-defined]');
    });

    it('maps reachable to ✅, unverified to ⚠️, and anything else to ❌', () => {
      const base = diag('m', 'ollama', ['worker'], false, 'r');
      expect(modelStatusIcon({ ...base, reachable: true })).toContain('✅');
      expect(modelStatusIcon({ ...base, unverified: true })).toContain('⚠️');
      expect(modelStatusIcon(base)).toContain('❌');
    });

    it('marks unverified rows with a warning and ends with the count line', () => {
      const report = formatDoctorReport([
        diag('ok-m', 'ollama', ['worker'], true, 'ok'),
        diag('unv-m', 'anthropic', ['boss'], false, 'unverified — no auth evidence: x', { unverified: true }),
        diag('bad-m', 'openai', ['worker'], false, 'gone'),
      ]);
      const line = lineFor(report, 'unv-m');
      expect(line).toContain('⚠️');
      expect(line).not.toContain('❌');
      expect(report.split('\n').at(-1)).toContain('1/3 models reachable, 1 unverified (no auth evidence)');
    });

    it.each([
      { name: 'every model is unreachable', tiers: ['worker'], reachable: false, expected: false },
      { name: 'the only reachable model is boss-tier', tiers: ['boss'], reachable: true, expected: false },
      { name: 'a worker-tier model is reachable', tiers: ['worker'], reachable: true, expected: true },
      {
        name: 'a worker_fallback-tier model is reachable',
        tiers: ['checker', 'worker_fallback'],
        reachable: true,
        expected: true,
      },
    ])('hasReachableWorker is $expected when $name', ({ tiers, reachable, expected }) => {
      expect(hasReachableWorker([diag('m', 'anthropic', tiers, reachable, 'r')])).toBe(expected);
    });
  });

  describe('constitution scaffolder', () => {
    const TEMPLATE = `# Constitution Template

Some prose about writing a constitution.

## Format

\`\`\`markdown
---
product: <product-name>
version: 1
checkers:
  - example-checker
enforced_on: [plan, build, check]
---

# <Product> Constitution

## Purpose
<One paragraph>

## Standards
\`\`\`

## Writing a Constitution

More prose here.
`;

    it('scaffoldConstitution fills the product name into the extracted skeleton', () => {
      const result = scaffoldConstitution(TEMPLATE, 'acme-app');
      expect(result).toContain('product: "acme-app"');
      expect(result).toContain('# Acme App Constitution');
      for (const gone of ['<product-name>', '<Product>', 'Writing a Constitution']) expect(result).not.toContain(gone);
    });

    it('scaffoldConstitution quotes digits and collapses repeated/trailing separators', () => {
      expect(scaffoldConstitution(TEMPLATE, '2024')).toContain('product: "2024"');
      expect(scaffoldConstitution(TEMPLATE, 'acme--app')).toContain('# Acme App Constitution');
      expect(scaffoldConstitution(TEMPLATE, 'acme-')).toContain('# Acme Constitution');
    });

    it('scaffoldConstitution throws when no ```markdown block exists', () => {
      expect(() => scaffoldConstitution('# just some docs, no fenced block', 'acme-app')).toThrow();
    });

    it('assertValidProduct rejects unsafe names and accepts normal ones', () => {
      for (const bad of ['../evil', '_reserved', 'a/b'])
        expect(() => assertValidProduct(bad)).toThrow(InvalidProductNameError);
      expect(() => assertValidProduct('acme-app')).not.toThrow();
    });
  });

  describe('readActiveProduct', () => {
    it.each([
      { name: 'the trimmed product name', exists: true, content: 'alpha\n', expected: 'alpha' },
      { name: 'undefined for a missing file', exists: false, content: '', expected: undefined },
      { name: 'undefined for a whitespace-only file', exists: true, content: '  \n\t ', expected: undefined },
    ])('returns $name', ({ exists, content, expected }) => {
      expect(readActiveProduct('/repo/.factory/product', { fileExists: () => exists, readFile: () => content })).toBe(
        expected,
      );
    });

    it.each([
      { name: 'the project config directory', env: { FACTORY_PROJECT_CONFIG_DIR: tmpdir() }, expected: 'external' },
      { name: 'the checkout when unset', env: {}, expected: 'checkout' },
    ])('reads product from $name (#4339)', ({ env, expected }) => {
      const external = join(tmpdir(), 'product');
      expect(
        readActiveProduct('/repo/.factory/product', {
          env,
          fileExists: (p) => p === external || p === '/repo/.factory/product',
          readFile: (p) => (p === external ? 'external' : 'checkout'),
        }),
      ).toBe(expected);
    });
  });

  describe('publish contract', () => {
    it('PREREQUISITES_TEXT names gh auth, GITHUB_TOKEN and every supported coding agent', () => {
      for (const re of [
        /gh auth/,
        /GITHUB_TOKEN/,
        /supported coding agent/,
        /Codex/,
        /OpenCode/,
        /Claude Code/,
        /\bPi\b/,
      ]) {
        expect(PREREQUISITES_TEXT).toMatch(re);
      }
      expect(PREREQUISITES_TEXT).toContain('GitHub Copilot CLI');
      expect(PREREQUISITES_TEXT).not.toMatch(/Claude Code CLI installed and authenticated \(Claude subscription\)/);
    });

    it('HELP_FOOTER_TEXT points at the config reference, per-command help, and the docs', () => {
      for (const part of [
        'Common environment variables:',
        'FACTORY_MERGE=1',
        'docs/config.example.yaml',
        'factory <command> --help',
        'https://github.com/on-par/software-factory#readme',
      ]) {
        expect(HELP_FOOTER_TEXT).toContain(part);
      }
    });

    it('pins the publish-critical fields of package.json and registers its version', () => {
      const cliPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
      expect(cliPkg.files).toEqual(['dist', 'schemas', '!dist/.tsbuildinfo']);
      expect(cliPkg.publishConfig.access).toBe('public');
      expect(cliPkg.bin.factory).toBe('dist/cli.js');
      expect(cliPkg.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(getCliVersion()).toBe(cliPkg.version);
    });
  });

  describe('resume-approved sweep', () => {
    it.each([
      ['factory/154-land-awaiting', undefined, 154],
      ['factory/7-', undefined, 7],
      ['factory/9-a', 'factory', 9],
      ['sf/9-a', 'sf', 9],
      ['ship-it/9-a', 'sf', undefined],
      ['factory/9-a', 'sf', undefined],
      ['factory/abc-x', undefined, undefined],
      ['main', undefined, undefined],
    ])('issueFromFactoryBranch(%s, %s) is %s', (branch, prefix, expected) => {
      expect(issueFromFactoryBranch(branch, prefix)).toBe(expected);
    });

    const prPage = (nodes: unknown[], endCursor: string | null = null) => ({
      repository: { pullRequests: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } },
    });

    it('listOpenFactoryPRs keeps only branches on the requested prefix', async () => {
      const nodes = ['factory/1-a', 'ship-it/2-b', 'chore/3-c', 'sf/4-d'].map((headRefName, i) => ({
        number: i + 1,
        headRefName,
      }));
      const octokit: any = { graphql: async () => prPage(nodes) };
      expect((await listOpenFactoryPRs(octokit, 'o', 'r', 'factory')).map((p) => p.number)).toEqual([1]);
      expect((await listOpenFactoryPRs(octokit, 'o', 'r', 'sf')).map((p) => p.number)).toEqual([4]);
    });

    it('listOpenFactoryPRs paginates through every page', async () => {
      const cursors: unknown[] = [];
      const octokit: any = {
        graphql: async (_query: string, vars: any) => {
          cursors.push(vars.cursor);
          return vars.cursor
            ? prPage([{ number: 3, headRefName: 'factory/3-b', reviewDecision: 'REVIEW_REQUIRED', isDraft: true }])
            : prPage(
                [
                  { number: 1, headRefName: 'factory/1-a', reviewDecision: 'APPROVED', isDraft: false },
                  { number: 2, headRefName: 'chore/unrelated', reviewDecision: null, isDraft: false },
                ],
                'CURSOR1',
              );
        },
      };
      expect(await listOpenFactoryPRs(octokit, 'on-par', 'software-factory')).toEqual([
        { number: 1, branch: 'factory/1-a', reviewDecision: 'APPROVED', isDraft: false },
        { number: 3, branch: 'factory/3-b', reviewDecision: 'REVIEW_REQUIRED', isDraft: true },
      ]);
      expect(cursors).toEqual([undefined, 'CURSOR1']);
    });

    describe('sweepApprovedPRs', () => {
      const repoRoot = '/repo';
      const ghRepo = 'on-par/software-factory';
      const paths: any = { events: '/repo/.factory/events.ndjson', mergeLock: '/repo/.factory/merge.lock' };
      const octokit: any = { fake: 'octokit' };
      const sweep = (prs: unknown[], land: (...args: any[]) => Promise<unknown>, events: any[] = [], opts?: any) => {
        const listCalls: unknown[][] = [];
        const deps: any = {
          createOctokit: () => octokit,
          loadConfig: () => ({ merge: { auto: true, comment: '' }, ci: { skip: false, comment: '' } }),
          listPRs: async (...args: unknown[]) => (listCalls.push(args), prs),
          land,
          emitEvent: (eventsFile: string, type: string, issue: string | number, msg: string) =>
            events.push([eventsFile, type, issue, msg]),
          writeLine: () => {},
        };
        return { listCalls, run: () => sweepApprovedPRs(repoRoot, ghRepo, paths, deps, opts) };
      };

      it('lands an approved PR through the existing serialized merge path', async () => {
        const landCalls: unknown[][] = [];
        const events: any[] = [];
        const { run } = sweep(
          [{ number: 320, branch: 'factory/12-x', reviewDecision: 'APPROVED' }],
          async (...args) => (landCalls.push(args), { branch: 'factory/12-x', prNumber: 320 }),
          events,
        );
        expect(await run()).toEqual({ landed: [320], skipped: [], failed: [] });
        expect(landCalls).toEqual([[12, repoRoot, ghRepo, paths, octokit, false, undefined]]);
        expect(events).toEqual([
          [paths.events, 'resume-approved', '-', 'sweep: 1 landed, 0 skipped, 0 failed of 1 open factory PRs'],
        ]);
      });

      it('lands approved PRs on the resolved prefix', async () => {
        const landCalls: any[] = [];
        const { run, listCalls } = sweep(
          [
            { number: 40, branch: 'factory/30-x', reviewDecision: 'APPROVED' },
            { number: 41, branch: 'factory/31-y', reviewDecision: 'APPROVED' },
          ],
          async (...args) => (landCalls.push(args), { branch: '', prNumber: 0 }),
          [],
          { branchPrefix: 'factory' },
        );
        expect((await run()).landed).toEqual([40, 41]);
        expect(landCalls.map((c) => [c[0], c[6]])).toEqual([
          [30, 'factory'],
          [31, 'factory'],
        ]);
        expect(listCalls[0][3]).toBe('factory');
      });

      it('skips unapproved and unparseable PRs without landing or throwing, idempotently', async () => {
        const landCalls: unknown[] = [];
        const { run } = sweep(
          [
            { number: 1, branch: 'factory/1-a', reviewDecision: 'REVIEW_REQUIRED' },
            { number: 2, branch: 'factory/2-b', reviewDecision: undefined },
            { number: 3, branch: 'factory/x-bad', reviewDecision: 'APPROVED' },
          ],
          async (...args) => (landCalls.push(args), { branch: '', prNumber: 0 }),
        );
        const run1 = await run();
        expect(await run()).toEqual(run1);
        expect(landCalls).toEqual([]);
        expect(run1).toEqual({
          landed: [],
          skipped: [
            { pr: 1, branch: 'factory/1-a', reason: 'not approved (reviewDecision: REVIEW_REQUIRED)' },
            { pr: 2, branch: 'factory/2-b', reason: 'not approved (reviewDecision: none)' },
            { pr: 3, branch: 'factory/x-bad', reason: 'no issue number in branch' },
          ],
          failed: [],
        });
      });

      it('does not abort the sweep when one landing attempt fails', async () => {
        const events: any[] = [];
        const { run } = sweep(
          [
            { number: 10, branch: 'factory/10-a', reviewDecision: 'APPROVED' },
            { number: 11, branch: 'factory/11-b', reviewDecision: 'APPROVED' },
          ],
          async (issueNum: number) => {
            if (issueNum === 10) throw new LandConflictError('land sync conflict on factory/10-a — parked');
            return { branch: 'factory/11-b', prNumber: 11 };
          },
          events,
        );
        const result = await run();
        expect(result.landed).toEqual([11]);
        expect(result.skipped).toEqual([]);
        expect(result.failed).toEqual([{ pr: 10, issue: 10, reason: expect.stringContaining('land sync conflict') }]);
        expect(events.find((e) => e[1] === 'resume-approved')[3]).toBe(
          'sweep: 1 landed, 0 skipped, 1 failed of 2 open factory PRs',
        );
      });
    });
  });
});

describe('withRepoRunLock', () => {
  const paths = getFactoryPaths('/repo');
  const recordEvents = (events: any[]) => (eventsFile: string, type: string, issue: unknown, msg: string) => {
    events.push({ eventsFile, type, issue, msg });
  };

  it('returns the wrapped function value when the lock is free', async () => {
    const result = await withRepoRunLock(paths, 'factory run', async () => 'ok', {
      runLock: async (_paths, _scope, fn) => fn(),
    });
    expect(result).toBe('ok');
  });

  it('maps RunLockHeldError to a CliExitError(2) naming the holder and remedy, and records run_lock_conflict', async () => {
    const events: any[] = [];
    const holder = { pid: 4321, command: 'factory run', startedAt: '2026-01-01T00:00:00.000Z', host: 'other-host' };
    const err = await withRepoRunLock(paths, 'factory run-issue', async () => 'unreachable', {
      runLock: async () => Promise.reject(new RunLockHeldError(paths.runLock, holder)),
      emitEvent: recordEvents(events),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliExitError);
    expect((err as CliExitError).code).toBe(2);
    expect((err as CliExitError).message).toContain('4321');
    expect((err as CliExitError).message).toContain('stop that run');
    expect(events).toEqual([expect.objectContaining({ eventsFile: paths.events, type: 'run_lock_conflict' })]);
  });

  it('uses checkout scope by default and forwards an issue scope, naming the conflicting lock dir in the remedy', async () => {
    const scopes: unknown[] = [];
    const runLock: typeof withScopedRunLock = async (_paths, scope, fn) => (scopes.push(scope), fn());
    await withRepoRunLock(paths, 'factory run', async () => 'ok', { runLock });
    const issueScope = { kind: 'issue', key: workKeyFromIssue(5) } as const;
    await withRepoRunLock(paths, 'factory ship', async () => 'ok', { runLock, scope: issueScope });
    expect(scopes).toEqual([{ kind: 'checkout' }, issueScope]);

    const conflictDir = '/repo/.factory/locks/run/5';
    const err = await withRepoRunLock(paths, 'factory ship', async () => 'unreachable', {
      scope: issueScope,
      runLock: async () => Promise.reject(new RunLockHeldError(conflictDir, { pid: 99 })),
      emitEvent: () => {},
    }).catch((e: unknown) => e);
    expect((err as CliExitError).message).toContain(`remove ${conflictDir}`);
  });

  it('passes through a non-RunLockHeldError failure unchanged, without emitting an event', async () => {
    const events: any[] = [];
    await expect(
      withRepoRunLock(paths, 'factory run', async () => 'unreachable', {
        runLock: async () => Promise.reject(new Error('boom')),
        emitEvent: recordEvents(events),
      }),
    ).rejects.toThrow('boom');
    expect(events).toEqual([]);
  });

  it('emits lock-stolen through emitEvent when the injected runLock reclaims a dead holder', async () => {
    const events: any[] = [];
    await withRepoRunLock(paths, 'factory supervise', async () => 'ok', {
      runLock: async (_paths, _scope, fn, opts: any) => (opts.onReclaim(4321), fn()),
      emitEvent: recordEvents(events),
    });
    expect(events).toEqual([
      expect.objectContaining({ eventsFile: paths.events, type: 'lock-stolen', msg: expect.stringContaining('4321') }),
    ]);
  });
});

describe('runFeedbackCommand (#1851)', () => {
  const deps = (over: Record<string, unknown> = {}): any => ({
    github: {
      getPull: async () => ({ headRef: 'x', title: 't', url: 'u' }),
      listReviews: async () => [],
      listReviewComments: async () => [],
    },
    filing: {
      listCandidateIssues: async () => [],
      searchIssues: async () => [],
      createIssue: async () => ({ number: 9 }),
      updateIssue: async () => {},
      commentIssue: async () => {},
    },
    paths: { events: '/nowhere/events', plans: '/p', logs: '/l' },
    now: () => new Date(0),
    host: 'h',
    repo: 'acme/tools',
    ...over,
  });
  const PR = 'https://github.com/o/r/pull/1';

  it('prints the filed issue', async () => {
    const lines: string[] = [];
    await runFeedbackCommand(PR, { note: 'gap' }, deps(), (l) => lines.push(l));
    expect(lines).toEqual(['Filed acme/tools#9']);
  });

  it('maps a missing target repo and validation errors to exit 2, and rethrows other errors', async () => {
    await expect(runFeedbackCommand(PR, { note: 'gap' }, deps({ repo: undefined }))).rejects.toMatchObject({ code: 2 });
    await expect(runFeedbackCommand('bogus', {}, deps())).rejects.toMatchObject({ code: 2 });
    const failing = deps({ github: { getPull: async () => Promise.reject(new Error('boom')) } });
    await expect(runFeedbackCommand(PR, {}, failing)).rejects.toThrow('boom');
  });

  it('cmdFeedback rejects a malformed --repo or URL with exit 2 before any network call', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_test');
    try {
      await expect(cmdFeedback(PR, { repo: 'nope' })).rejects.toMatchObject({
        code: 2,
        message: expect.stringContaining('--repo must be owner/name'),
      });
      await expect(cmdFeedback('bogus', {})).rejects.toMatchObject({ code: 2 });
      await expect(cmdFeedback('bogus', { branchPrefix: 'ship-it' })).rejects.toMatchObject({ code: 2 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('readOriginSlug parses the origin remote and never throws', async () => {
    const ok: any = { exec: async () => ({ stdout: 'git@github.com:acme/tools.git\n' }) };
    expect(await readOriginSlug(ok)).toBe('acme/tools');
    const fail: any = { exec: async () => Promise.reject(new Error('no origin')) };
    expect(await readOriginSlug(fail)).toBeNull();
  });
});

describe('cmdFilingPreview (#1858)', () => {
  it('exits 2 when no failure evidence matches the run id, with and without a branch prefix', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(cmdFilingPreview('no-such-run-1858', {})).rejects.toMatchObject({ code: 2 });
      await expect(cmdFilingPreview('no-such-run-1858', { branchPrefix: 'ship-it' })).rejects.toMatchObject({
        code: 2,
      });
    } finally {
      stderr.mockRestore();
    }
  });
});
