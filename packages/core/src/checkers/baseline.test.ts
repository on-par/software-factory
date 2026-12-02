import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import type { ModelRouter } from '../router/index.js';
import type { CheckerOutput, Constitution } from '../types/index.js';
import { runCommand } from '../utils/command-runner.js';
import { BaselineCache, hashBaselineCheckerConfig, hashBaselineEnv } from './baseline-cache.js';
import { dependencyInstallCommand, compareBaseline, extractFailingTestNames, runBaselineCheckers } from './baseline.js';
import { type CheckerContext, type runAllCheckers, summarizeCheckerOutputs } from './index.js';

const execFile = promisify(execFileCb);
const temp = createTempDirs();

afterEach(() => temp.cleanup());

const out = (checker: string, result: CheckerOutput['result'], details = ''): CheckerOutput => ({
  checker,
  result,
  details,
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFile('git', args, { cwd })).stdout.trim();
}

async function initRepo(files: Record<string, string>): Promise<{ repo: string; sha: string }> {
  const repo = await temp.make('baseline-repo-');
  await git(repo, 'init', '--initial-branch=main');
  await git(repo, 'config', 'user.email', 'tests@example.com');
  await git(repo, 'config', 'user.name', 'Tests');
  for (const [name, body] of Object.entries(files)) await writeFile(join(repo, name), body);
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'A');
  return { repo, sha: await git(repo, 'rev-parse', 'HEAD') };
}

async function makeTwoCommitRepo(): Promise<{ repo: string; shaA: string; shaB: string }> {
  const { repo, sha: shaA } = await initRepo({ 'f.txt': 'A' });
  await writeFile(join(repo, 'f.txt'), 'B');
  await git(repo, 'commit', '-am', 'B');
  const shaB = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'uncommitted.txt'), 'wip');
  return { repo, shaA, shaB };
}

const router = {} as ModelRouter;

function makeOpts(repo: string, shaA: string, extra: Partial<Parameters<typeof runBaselineCheckers>[0]> = {}) {
  const env = { FACTORY_HEADLESS: '1', PORT: '3100' };
  const ctx: CheckerContext = { worktree: repo, specPath: join(repo, 'spec.md'), env };
  return {
    env,
    opts: {
      baseSha: shaA,
      laneWorktree: repo,
      failing: [out('tests', 'FAIL'), out('design_smells', 'FAIL'), out('custom_x', 'FAIL'), out('lint', 'PASS')],
      ctx,
      router,
      constitution: null,
      ...extra,
    },
  };
}

async function worktreeList(repo: string): Promise<string[]> {
  const porcelain = await git(repo, 'worktree', 'list', '--porcelain');
  return porcelain.split('\n').filter((l) => l.startsWith('worktree '));
}

const cacheFilePath = async () => join(await temp.make('baseline-cache-'), 'baseline-cache.json');

function trackedTempDir() {
  const state = { parent: '' };
  return { state, makeTempDir: async () => (state.parent = await temp.make('factory-baseline-')) };
}

const throwingCheckers = (async () => {
  throw new Error('kaboom');
}) as typeof runAllCheckers;

describe('extractFailingTestNames', () => {
  it('parses vitest, TAP, .NET and pytest lines, dedupes, and returns [] without names', () => {
    const details = [
      ' FAIL  a.test.ts > one',
      ' × two',
      'not ok 3 - three',
      'failed Ns.Class.Test (12ms)',
      ' FAIL  a.test.ts > one',
      'pytest failed: FAILED tests/x.py::test_a - AssertionError',
      'FAILED tests/y.py::test_b[1-2] - boom',
    ].join('\n');
    expect(extractFailingTestNames(details)).toEqual([
      'a.test.ts > one',
      'two',
      'three',
      'Ns.Class.Test',
      'tests/x.py::test_a',
      'tests/y.py::test_b[1-2]',
    ]);
    expect(extractFailingTestNames('npm ERR! something')).toEqual([]);
  });
});

describe('dependencyInstallCommand', () => {
  it.each<[string[], string[] | null]>([
    [['pyproject.toml'], null],
    [
      ['package.json', 'package-lock.json'],
      ['npm', 'ci', '--no-audit', '--no-fund'],
    ],
    [
      ['package.json', 'pnpm-lock.yaml'],
      ['pnpm', 'install', '--frozen-lockfile'],
    ],
    [
      ['package.json', 'yarn.lock'],
      ['yarn', 'install', '--frozen-lockfile'],
    ],
    [
      ['package.json', 'bun.lockb'],
      ['bun', 'install', '--frozen-lockfile'],
    ],
    [['package.json'], ['npm', 'install', '--no-audit', '--no-fund', '--no-package-lock']],
  ])('%o -> %o', async (files, expected) => {
    const dir = await temp.make('baseline-install-');
    for (const f of files) await writeFile(join(dir, f), '');
    expect(dependencyInstallCommand(dir)).toEqual(expected);
  });
});

describe('compareBaseline', () => {
  it('reports clean-on-base for PASS and SKIP', () => {
    expect(
      compareBaseline([out('tests', 'FAIL'), out('lint', 'FAIL')], [out('tests', 'PASS'), out('lint', 'SKIP')]),
    ).toEqual([
      { checker: 'tests', verdict: 'clean-on-base', baseResult: 'PASS' },
      { checker: 'lint', verdict: 'clean-on-base', baseResult: 'SKIP' },
    ]);
  });

  it('reports fails-on-base, comparing test names when both name tests', () => {
    expect(compareBaseline([out('lint', 'FAIL', 'x')], [out('lint', 'FAIL', 'y')])).toEqual([
      { checker: 'lint', verdict: 'fails-on-base', baseResult: 'FAIL', baseDetails: 'y' },
    ]);
    const [c] = compareBaseline([out('tests', 'FAIL', 'FAIL a\nFAIL b')], [out('tests', 'FAIL', 'FAIL a\nFAIL c')]);
    expect(c.sharedFailingTests).toEqual(['a']);
    expect(c.newFailingTests).toEqual(['b']);
  });

  it('reports not-run for diff-scoped, custom and missing checkers', () => {
    const result = compareBaseline(
      [out('worker_output', 'FAIL'), out('design_smells', 'FAIL'), out('custom_x', 'FAIL'), out('tests', 'FAIL')],
      [],
    );
    expect(result.map((r) => r.verdict)).toEqual(['not-run', 'not-run', 'not-run', 'not-run']);
    expect(result[0].reason).toContain('change diff');
    expect(result[2].reason).toContain('spec');
    expect(result[3].reason).toBe('no result on base');
  });
});

describe('runBaselineCheckers', () => {
  it('runs in an isolated detached worktree at the base SHA, never changes the lane worktree, and cleans up', async () => {
    const { repo, shaA, shaB } = await makeTwoCommitRepo();
    const seen: Record<string, unknown> = {};
    const tmp = trackedTempDir();
    const { env, opts } = makeOpts(repo, shaA, {
      deps: {
        makeTempDir: tmp.makeTempDir,
        runCheckers: (async (ctx: CheckerContext, _r: unknown, _c: unknown, _t: unknown, only?: readonly string[]) => {
          Object.assign(seen, {
            worktree: ctx.worktree,
            env: ctx.env,
            only,
            head: await git(ctx.worktree, 'rev-parse', 'HEAD'),
            content: await readFile(join(ctx.worktree, 'f.txt'), 'utf8'),
          });
          return summarizeCheckerOutputs([out('tests', 'PASS')]);
        }) as typeof runAllCheckers,
      },
    });

    const report = await runBaselineCheckers(opts);

    expect(seen.worktree).not.toBe(repo);
    expect(seen.env).toBe(env);
    expect(seen).toMatchObject({ only: ['tests'], head: shaA, content: 'A' });
    expect(report.checkers.find((c) => c.checker === 'tests')?.verdict).toBe('clean-on-base');
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(shaB);
    expect(await git(repo, 'branch', '--show-current')).toBe('main');
    expect(await readFile(join(repo, 'uncommitted.txt'), 'utf8')).toBe('wip');
    expect(existsSync(tmp.state.parent)).toBe(false);
    expect(await worktreeList(repo)).toHaveLength(1);
  });

  it('cleans up, reports an error and caches nothing when the runner throws', async () => {
    const { repo, shaA } = await makeTwoCommitRepo();
    const tmp = trackedTempDir();
    const file = await cacheFilePath();
    const { opts } = makeOpts(repo, shaA, {
      cache: new BaselineCache(file),
      deps: { makeTempDir: tmp.makeTempDir, runCheckers: throwingCheckers },
    });
    const report = await runBaselineCheckers(opts);
    expect(report.error).toMatch(/^baseline run failed/);
    expect(existsSync(tmp.state.parent)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(await worktreeList(repo)).toHaveLength(1);
  });

  it('reports an error for an unresolvable SHA without running checkers or caching', async () => {
    const { repo } = await makeTwoCommitRepo();
    const tmp = trackedTempDir();
    const file = await cacheFilePath();
    let ran = false;
    const { opts } = makeOpts(repo, 'deadbeef'.repeat(5), {
      cache: new BaselineCache(file),
      deps: {
        makeTempDir: tmp.makeTempDir,
        runCheckers: (async () => {
          ran = true;
          return summarizeCheckerOutputs([]);
        }) as typeof runAllCheckers,
      },
    });
    const report = await runBaselineCheckers(opts);
    expect(report.error).toMatch(/^git worktree add failed/);
    expect(ran).toBe(false);
    expect(existsSync(tmp.state.parent)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('creates nothing when no failing checker is runnable', async () => {
    const { repo, shaA } = await makeTwoCommitRepo();
    let touched = false;
    const { opts } = makeOpts(repo, shaA, {
      failing: [out('design_smells', 'FAIL')],
      deps: {
        makeTempDir: async () => {
          touched = true;
          return '';
        },
        runCheckers: throwingCheckers,
      },
    });
    const report = await runBaselineCheckers(opts);
    expect(touched).toBe(false);
    expect(report.error).toBeUndefined();
    expect(report.checkers.map((c) => c.verdict)).toEqual(['not-run']);
  });

  describe('dependency install (#2576)', () => {
    const makeJsRepo = () =>
      initRepo({ 'package.json': '{"name":"x","version":"1.0.0"}', 'package-lock.json': '{"lockfileVersion":3}' });

    function stubInstall(exitCode: number) {
      const installs: Array<{ argv: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
      const order: string[] = [];
      const runCommandStub = (async (argv, options) => {
        if (argv[0] === 'git') return runCommand(argv, options);
        installs.push({ argv: [...argv], cwd: options?.cwd, env: options?.env });
        order.push('install');
        const stderr = exitCode === 0 ? '' : 'npm ERR! network';
        return { command: argv, stdout: '', stderr, exitCode, killed: false, timedOut: false };
      }) as typeof runCommand;
      return { installs, order, runCommandStub };
    }

    it('runs npm ci in the base worktree, with the lane env, before any checker', async () => {
      const { repo, sha } = await makeJsRepo();
      const { installs, order, runCommandStub } = stubInstall(0);
      let checkedIn = '';
      const { env, opts } = makeOpts(repo, sha, {
        deps: {
          runCommand: runCommandStub,
          runCheckers: (async (ctx: CheckerContext) => {
            order.push('checkers');
            checkedIn = ctx.worktree;
            return summarizeCheckerOutputs([out('tests', 'PASS')]);
          }) as typeof runAllCheckers,
        },
      });

      const report = await runBaselineCheckers(opts);

      expect(report.error).toBeUndefined();
      expect(order).toEqual(['install', 'checkers']);
      expect(installs[0]).toMatchObject({ argv: ['npm', 'ci', '--no-audit', '--no-fund'], cwd: checkedIn });
      expect(installs[0].env).toBe(env);
    });

    it('reports an error, runs no checker and caches nothing when the install fails, since that says nothing about the base code', async () => {
      const { repo, sha } = await makeJsRepo();
      const file = await cacheFilePath();
      const tmp = trackedTempDir();
      let ran = false;
      const { opts } = makeOpts(repo, sha, {
        cache: new BaselineCache(file),
        deps: {
          runCommand: stubInstall(1).runCommandStub,
          makeTempDir: tmp.makeTempDir,
          runCheckers: (async () => {
            ran = true;
            return summarizeCheckerOutputs([]);
          }) as typeof runAllCheckers,
        },
      });

      const report = await runBaselineCheckers(opts);

      expect(report.error).toMatch(/^base dependency install failed \(npm ci --no-audit --no-fund\): npm ERR! network/);
      expect(ran).toBe(false);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(tmp.state.parent)).toBe(false);
      expect(await worktreeList(repo)).toHaveLength(1);
    });
  });

  describe('cache (#1926): issues sharing a base SHA reuse its base results instead of re-running slow checkers', () => {
    function recorder() {
      const filters: string[][] = [];
      const commands: string[][] = [];
      const deps = {
        runCommand: ((argv, options) => {
          commands.push([...argv]);
          return runCommand(argv, options);
        }) satisfies typeof runCommand,
        runCheckers: (async (_ctx, _router, _c, _t, only: string[]) => {
          filters.push(only);
          return summarizeCheckerOutputs(only.map((n) => out(n, 'FAIL', 'base')));
        }) as typeof runAllCheckers,
      };
      return { filters, commands, deps };
    }

    const seed = (file: string, sha: string, env: Record<string, string>, constitution: Constitution | null = null) =>
      new BaselineCache(file).set(sha, hashBaselineEnv(env), hashBaselineCheckerConfig(constitution), [
        out('tests', 'FAIL', 'base'),
      ]);

    const storedKeys = async (file: string) => Object.keys(JSON.parse(await readFile(file, 'utf-8')).entries);

    it('runs on a miss and stores the base result', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      const { filters, deps } = recorder();
      const { env, opts } = makeOpts(repo, shaA, { deps, cache: new BaselineCache(file) });
      const report = await runBaselineCheckers(opts);
      expect(filters).toEqual([['tests']]);
      expect(await storedKeys(file)).toEqual([`${shaA}:${hashBaselineEnv(env)}:tests`]);
      expect(report.checkers.find((c) => c.checker === 'tests')?.cached).toBeUndefined();
    });

    it('reuses a cached result without creating a worktree', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      const { env, opts } = makeOpts(repo, shaA);
      await seed(file, shaA, env);
      const { filters, commands, deps } = recorder();
      const report = await runBaselineCheckers({ ...opts, deps, cache: new BaselineCache(file) });
      expect(filters).toEqual([]);
      expect(commands.some((c) => c.includes('worktree'))).toBe(false);
      expect(report.checkers.find((c) => c.checker === 'tests')).toMatchObject({
        verdict: 'fails-on-base',
        cached: true,
      });
      expect(report.checkers.find((c) => c.checker === 'design_smells')?.cached).toBeUndefined();
    });

    const constitutionWith = (checkers: string[]): Constitution => ({
      product: 'p',
      version: 1,
      checkers,
      body: '',
      path: 'c.md',
      source: 'repo',
    });

    it('writes no cache entry for an unknown checker (#2563)', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      const { opts } = makeOpts(repo, shaA, {
        constitution: constitutionWith(['typecheck']),
        failing: [out('typecheck', 'FAIL')],
        cache: new BaselineCache(file),
      });
      await runBaselineCheckers(opts);
      const keys = existsSync(file) ? await storedKeys(file) : [];
      expect(keys.filter((k) => k.endsWith(':typecheck'))).toEqual([]);
    });

    it('re-runs the base when the constitution checker list changes (#2563)', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      const constitutionA = constitutionWith(['tests']);
      const { env, opts } = makeOpts(repo, shaA);
      await seed(file, shaA, env, constitutionA);
      const changed = recorder();
      const report = await runBaselineCheckers({
        ...opts,
        constitution: constitutionWith(['tests', 'lint']),
        deps: changed.deps,
        cache: new BaselineCache(file),
      });
      expect(changed.filters).toEqual([['tests']]);
      expect(report.checkers.find((c) => c.checker === 'tests')?.cached).toBeUndefined();
      await seed(file, shaA, env, constitutionA);
      const same = recorder();
      await runBaselineCheckers({
        ...opts,
        constitution: constitutionA,
        deps: same.deps,
        cache: new BaselineCache(file),
      });
      expect(same.filters).toEqual([]);
    });

    it.each<[string, Record<string, string>, Record<string, string>, string[][]]>([
      ['misses when the applied laneEnv changes', { FACTORY_HEADLESS: '1' }, {}, [['tests']]],
      [
        'ignores volatile env keys',
        { FACTORY_HEADLESS: '1', PORT: '4001' },
        { FACTORY_HEADLESS: '1', PORT: '4002' },
        [],
      ],
    ])('%s', async (_label, seededEnv, runEnv, expectedFilters) => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      await seed(file, shaA, seededEnv);
      const { filters, deps } = recorder();
      const { opts } = makeOpts(repo, shaA, { deps, cache: new BaselineCache(file) });
      await runBaselineCheckers({ ...opts, ctx: { ...opts.ctx, env: runEnv } });
      expect(filters).toEqual(expectedFilters);
      expect(await storedKeys(file)).toHaveLength(expectedFilters.length + 1);
    });

    it('runs only the cache misses', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const file = await cacheFilePath();
      const { env, opts } = makeOpts(repo, shaA);
      await seed(file, shaA, env);
      const { filters, deps } = recorder();
      const report = await runBaselineCheckers({
        ...opts,
        failing: [out('tests', 'FAIL'), out('lint', 'FAIL')],
        deps,
        cache: new BaselineCache(file),
      });
      expect(filters).toEqual([['lint']]);
      expect(report.checkers.map((c) => [c.checker, c.cached])).toEqual([
        ['tests', true],
        ['lint', undefined],
      ]);
    });

    it('treats cache read and write errors as misses', async () => {
      const { repo, shaA } = await makeTwoCommitRepo();
      const { filters, deps } = recorder();
      class BrokenCache extends BaselineCache {
        override async get(): Promise<never> {
          throw new Error('read');
        }
        override async set(): Promise<never> {
          throw new Error('write');
        }
      }
      const { opts } = makeOpts(repo, shaA, { deps, cache: new BrokenCache('unused') });
      const report = await runBaselineCheckers(opts);
      expect(filters).toEqual([['tests']]);
      expect(report.error).toBeUndefined();
    });
  });
});
