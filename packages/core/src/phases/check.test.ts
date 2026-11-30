import { workKeyFromIssue } from '../work/work-key.js';
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { LaneLifecycleEventSchema } from '@on-par/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLifecycleBus } from '../bus/index.js';
import type { RoutesConfig } from '../config/index.js';
import { createPhaseTestSetup, stubModel, stubModelsConfig } from '../test-support/index.js';
import { ModelRouter } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import type { BaselineReport } from '../checkers/baseline.js';
import { BaselineCache } from '../checkers/baseline-cache.js';
import type { EvidencePlanResult } from '../checkers/evidence-plan.js';
import { describeDeterministicGate, detectDeterministicGate } from '../checkers/deterministic-gate.js';
import { schemaErrorCheckerOutput, unfilledPlaceholderCheckerOutput, unknownCheckerOutput } from '../checkers/index.js';
import type { CheckSummary, Constitution, ReworkInfo } from '../types/index.js';
import { renderEvidencePack } from '../reports/evidence-pack.js';
import {
  baseFailingCheckers,
  checkPhase,
  type EnvironmentFailure,
  excludeBaseFailing,
  isEnvironmentFailure,
  LENS_REVIEW_CHECKER,
  stuckSignature,
} from './check.js';
import { environmentLogPaths, renderEnvironmentReleaseComment } from './environment-release.js';

vi.setConfig({ testTimeout: 120_000 });

type Opts = Parameters<typeof checkPhase>[0];
type Result = CheckSummary['results'][number];
type Verdict = 'clean-on-base' | 'fails-on-base' | 'not-run';
type Worktree = { worktree: string; specPath: string };
type Script = NonNullable<NonNullable<ConstructorParameters<typeof StubModelExecutor>[0]>['scripts']>[string];

const models = stubModelsConfig({ 'stub-model': stubModel({ provider: 'openai' }) }, { boss: ['stub-model'] });
const twoModels = stubModelsConfig(
  { ...models.models, 'second-model': stubModel({ provider: 'openai' }) },
  { boss: ['stub-model', 'second-model'] },
);
const routes: RoutesConfig = { version: 1, routes: { build_claude: { tier: 'boss', description: 'stub' } } };
const codexModels = stubModelsConfig(
  {
    'codex-worker': stubModel({ provider: 'openai', capabilities: ['codex'], codex: true }),
    'claude-worker': stubModel({ provider: 'anthropic', capabilities: ['claude'] }),
  },
  { boss: ['codex-worker', 'claude-worker'] },
);
const codexRoutes: RoutesConfig = {
  version: 1,
  routes: {
    build_codex: { tier: 'boss', description: 'codex', requires: 'codex' },
    build_claude: { tier: 'boss', description: 'claude', requires: 'claude' },
  },
};

const execFile = promisify(execFileCb);
const setup = createPhaseTestSetup();
afterEach(() => setup.cleanup());

const PASS = { test: 'exit 0' };
const FAIL = { test: 'exit 1' };
const COMPILE_FAIL = { build: 'exit 1', test: 'exit 0' };
const PARTIAL = { build: 'exit 1', test: 'exit 0', lint: 'exit 1' };
const BASE = 'abc1234567';

const fail = (checker: string, details = ''): Result => ({ checker, result: 'FAIL', details });
const pass = (checker: string, details = ''): Result => ({ checker, result: 'PASS', details });
const summary = (...results: Result[]): CheckSummary => ({
  results,
  failures: results.filter((r) => r.result === 'FAIL').length,
  passes: results.filter((r) => r.result === 'PASS').length,
  skips: 0,
  total: results.length,
});
const report = (...entries: Array<[string, Verdict]>): BaselineReport => ({
  baseSha: BASE,
  checkers: entries.map(([checker, verdict]) => ({ checker, verdict })),
});
const baselineAll =
  (verdict: Verdict, extra: Partial<BaselineReport> = {}): NonNullable<Opts['runBaseline']> =>
  async (o) => ({
    baseSha: o.baseSha,
    checkers: o.failing.filter((r) => r.result === 'FAIL').map((r) => ({ checker: r.checker, verdict })),
    ...extra,
  });

async function wt(scripts?: Record<string, string>, files: Record<string, string> = {}, spec = '# Spec\n') {
  const worktree = await setup.worktree('check-phase-');
  const all = { ...(scripts ? { 'package.json': JSON.stringify({ scripts }) } : {}), ...files, 'spec.md': spec };
  for (const [path, contents] of Object.entries(all)) {
    await mkdir(dirname(join(worktree, path)), { recursive: true });
    await writeFile(join(worktree, path), contents);
  }
  return { worktree, specPath: join(worktree, 'spec.md') };
}

async function gitWt(withRemote: boolean) {
  const w = await wt(PASS);
  const git = (...args: string[]) => execFile('git', args, { cwd: w.worktree });
  await git('init', '--initial-branch=main');
  await git('config', 'user.email', 'tests@example.com');
  await git('config', 'user.name', 'Tests');
  await git('add', '.');
  await git('commit', '-m', 'initial');
  if (withRemote) await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const { stdout } = await git('rev-parse', 'HEAD');
  return { w, baseSha: stdout.trim() };
}

const evidenceWt = (issue: number, evidencePlan?: unknown[]) => {
  const artifact = {
    restatedProblem: 'Proof is needed.',
    approach: { chosen: 'Run it.', rejected: [] },
    interfacesTouched: [],
    targetTypes: [],
    signatures: [],
    callGraph: [],
    behaviorContract: ['Run after ordinary checks.'],
    verificationPlan: [{ command: 'npm test', passWhen: 'passes' }],
    riskBlastRadius: 'CHECK',
    openQuestions: [],
    evidencePlan: evidencePlan ?? [
      { kind: 'command', claim: `AC-${issue} passed claim`, command: 'test', passWhen: 'passes' },
      { kind: 'none', claim: `AC-${issue} second claim`, reason: 'documentation only' },
    ],
  };
  return wt({ test: 'true' }, {}, `---\ndesign: ${JSON.stringify(artifact)}\n---\nSpec\n`);
};

function makeRouter() {
  const stub = new StubModelExecutor({ defaultOutput: 'rework complete' });
  return { router: new ModelRouter(models, routes, false, stub), stub };
}

const scriptedRouter = (cfg: typeof models, steps: Script) =>
  new ModelRouter(
    cfg,
    routes,
    false,
    new StubModelExecutor({ scripts: { build_claude: steps }, defaultOutput: 'rework complete' }),
  );

const fakeRouter = (onRun?: (...args: any[]) => unknown, attempts: unknown[] = []) =>
  ({
    run: async (...args: any[]) => {
      await onRun?.(...args);
      return { model: 'fake-model', output: 'done', exitCode: 0, attempts };
    },
  }) as any;

async function run(w: Worktree, opts: Partial<Opts> = {}) {
  const { router, stub } = makeRouter();
  const logs: Array<[string, string, any]> = [];
  const result = await checkPhase({
    issue: workKeyFromIssue(77),
    router,
    constitution: null,
    log: (type, msg, extra) => void logs.push([type, msg, extra]),
    worktree: w.worktree,
    specPath: w.specPath,
    ...opts,
  });
  const of = (type: string) => logs.filter(([t]) => t === type);
  const rework = (type = 'rework') => of(type)[0]?.[2]?.rework as ReworkInfo | undefined;
  return { result, logs, stub, of, rework, msgs: logs.map(([, m]) => m) };
}

async function captureRework(opts: Partial<Opts> = {}) {
  const captured: any[] = [];
  const prompts: string[] = [];
  const out = await run(await wt(FAIL), {
    router: fakeRouter((_t: string, prompt: string, options: unknown) => {
      prompts.push(prompt);
      captured.push(options);
    }),
    maxReworkRounds: 1,
    runCheckers: async () => summary(fail('tests', 'npm test exited 1')),
    runCommand: async (command) => ({
      command,
      stdout: '',
      stderr: 'FAIL',
      exitCode: 1,
      killed: false,
      timedOut: false,
      ok: false,
    }),
    ...opts,
  });
  expect(captured.length).toBeGreaterThan(0);
  return { ...out, captured, prompts };
}

describe('partial base overlap (#1929)', () => {
  const both = summary(fail('tests', 'a broke'), fail('lint', 'b broke'));
  const partialBaseline = async (o: { baseSha: string }) =>
    ({
      baseSha: o.baseSha,
      checkers: [
        { checker: 'compile', verdict: 'fails-on-base' },
        { checker: 'lint', verdict: 'clean-on-base' },
      ],
    }) as BaselineReport;
  const partialRun = async (opts: Partial<Opts> = {}, w?: Worktree) =>
    run(w ?? (await wt(PARTIAL)), {
      issue: workKeyFromIssue(1929),
      maxReworkRounds: 1,
      diffBase: BASE,
      runBaseline: partialBaseline,
      ...opts,
    });

  it('baseFailingCheckers keeps fails-on-base checkers without new failing tests', () => {
    expect(baseFailingCheckers(report(['tests', 'fails-on-base'], ['lint', 'clean-on-base']))).toEqual(
      new Set(['tests']),
    );
    expect(baseFailingCheckers(undefined).size).toBe(0);
    expect(baseFailingCheckers({ baseSha: BASE, checkers: [], error: 'boom' }).size).toBe(0);
    expect(baseFailingCheckers(report(['tests', 'not-run'], ['lint', 'clean-on-base'])).size).toBe(0);
    const withNew = (newFailingTests: string[]): BaselineReport => ({
      baseSha: BASE,
      checkers: [{ checker: 'tests', verdict: 'fails-on-base', newFailingTests }],
    });
    expect(baseFailingCheckers(withNew(['x'])).size).toBe(0);
    expect(baseFailingCheckers(withNew([]))).toEqual(new Set(['tests']));
  });

  it('excludeBaseFailing drops only excluded FAIL results and recomputes counts', () => {
    const out = excludeBaseFailing(summary(fail('tests'), fail('lint'), pass('types')), new Set(['tests']));
    expect(out.results.map((r) => r.checker)).toEqual(['lint', 'types']);
    expect(out).toMatchObject({ failures: 1, total: 2, passes: 1 });
    const kept = excludeBaseFailing(summary(pass('tests'), fail('lint')), new Set(['tests']));
    expect(kept.results.map((r) => r.checker)).toEqual(['tests', 'lint']);
    const same = summary(fail('tests'));
    expect(excludeBaseFailing(same, new Set())).toBe(same);
  });

  it.each<[CheckSummary, string[], string[], string[]]>([
    [both, ['tests'], ['lint:'], ['tests:']],
    [both, [], ['lint:', 'tests:'], []],
    [summary(fail('tests', 'a broke')), ['tests'], ['tests:'], []],
  ])('stuckSignature case %#', (s, excluded, has, hasNot) => {
    const sig = stuckSignature(s, new Set(excluded));
    for (const n of has) expect(sig).toContain(n);
    for (const n of hasNot) expect(sig).not.toContain(n);
  });

  it('cross-run held matches the filtered or the full unfiltered signature', async () => {
    const first = await partialRun({ priorFailureSignature: 'never-matches' });
    expect(first.result.failureSignature).toContain('lint:');
    expect(first.result.failureSignature).not.toContain('compile:');
    const full = stuckSignature(first.result.summary, new Set());
    expect(full).toContain('compile:');
    for (const priorFailureSignature of [first.result.failureSignature as string, full]) {
      const held = await partialRun({ priorFailureSignature });
      expect(held.result.crossRunStuck).toBe(true);
      expect(held.stub.calls).toHaveLength(0);
    }
  });

  it('rework prompt and signature target only the lane-owned checker', async () => {
    const seen: string[][] = [];
    const { result, stub } = await partialRun({
      runBaseline: async (o) => {
        seen.push(o.failing.filter((r) => r.result === 'FAIL').map((r) => r.checker));
        return partialBaseline(o);
      },
    });
    expect(seen[0]).toEqual(expect.arrayContaining(['compile', 'lint']));
    expect(result.reworkRounds).toBe(1);
    expect(result.environment).toBeUndefined();
    expect(stub.calls[0].prompt).toContain('### lint');
    expect(stub.calls[0].prompt).not.toContain('### compile');
    expect(result.failureSignature).toContain('lint:');
    expect(result.failureSignature).not.toContain('compile:');
  });

  it('stops rework when only base-failing checkers remain', async () => {
    const w = await wt(PARTIAL);
    let calls = 0;
    const router = fakeRouter(async () => {
      calls++;
      await writeFile(join(w.worktree, 'package.json'), JSON.stringify({ scripts: { ...PARTIAL, lint: 'exit 0' } }));
    });
    const { result, msgs } = await partialRun({ router, maxReworkRounds: 2 }, w);
    expect(calls).toBe(1);
    expect(msgs.some((m) => m.includes('only base-failing checkers remain'))).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.failureSignature).toContain('compile:');
  });
});

describe('rework cause environment (#1927)', () => {
  const twoFail = summary(fail('tests'), fail('lint'));

  it.each<[CheckSummary, BaselineReport | undefined, boolean]>([
    [summary(fail('tests')), report(['tests', 'fails-on-base']), true],
    [twoFail, report(['tests', 'fails-on-base'], ['lint', 'fails-on-base']), true],
    [summary(fail('tests'), pass('lint')), report(['tests', 'fails-on-base'], ['lint', 'clean-on-base']), true],
    [summary(fail('tests')), undefined, false],
    [summary(fail('tests')), { baseSha: BASE, checkers: [], error: 'boom' }, false],
    [twoFail, report(['tests', 'fails-on-base'], ['lint', 'clean-on-base']), false],
    [twoFail, report(['tests', 'fails-on-base'], ['lint', 'not-run']), false],
    [twoFail, report(['tests', 'fails-on-base']), false],
    [summary(pass('tests')), report(['tests', 'fails-on-base']), false],
  ])('isEnvironmentFailure case %#', (s, r, expected) => {
    expect(isEnvironmentFailure(s, r)).toBe(expected);
  });

  const runWithVerdict = async (verdict: Verdict, extra: Partial<Opts> = {}, base: Partial<BaselineReport> = {}) => {
    const out = await run(await wt(COMPILE_FAIL), {
      maxReworkRounds: 1,
      diffBase: BASE,
      ...extra,
      runBaseline: baselineAll(verdict, base),
    });
    return { ...out, reworks: out.of('rework').map(([, , e]) => e.rework as ReworkInfo) };
  };

  it('skips rework and returns an environment failure when every failing checker fails on base (#1928)', async () => {
    const { reworks, result, stub } = await runWithVerdict('fails-on-base');
    expect(reworks).toEqual([]);
    expect(stub.calls).toHaveLength(0);
    expect(result.reworkRounds).toBe(0);
    expect(result.passed).toBe(false);
    expect(result.environment).toEqual({
      baseSha: BASE,
      failingChecks: expect.any(Array),
      cause: 'environment',
      logPaths: [],
    });
    expect(result.environment?.failingChecks.length).toBeGreaterThan(0);
    expect(result.environment?.confirmedLocally).toBeUndefined();
  });

  it('environment release carries confirmedLocally from the baseline (#3851)', async () => {
    const { result } = await runWithVerdict('fails-on-base', {}, { confirmedLocally: true });
    expect(result.environment?.confirmedLocally).toBe(true);
  });

  const configOutputs = [
    ['unknown-checker', unknownCheckerOutput('typecheck')],
    ['schema-error', schemaErrorCheckerOutput('checkers', 'is a string, not a list')],
    ['unfilled-placeholder', unfilledPlaceholderCheckerOutput('<checker-name>')],
  ] as const;

  it.each(configOutputs)('classifies a %s failure that also fails on base as cause=config (#2581)', async (_n, out) => {
    const { result, stub, msgs } = await run(await wt(FAIL), {
      maxReworkRounds: 1,
      diffBase: BASE,
      runCheckers: async () => summary(out),
      runBaseline: baselineAll('fails-on-base'),
    });
    expect(result.environment?.cause).toBe('config');
    expect(result.reworkRounds).toBe(0);
    expect(stub.calls).toHaveLength(0);
    expect(msgs.some((m) => m.includes('cause=config'))).toBe(true);
  });

  it.each(configOutputs.slice(1))('classifies a lane-only %s rework round as cause=config (#2582)', async (_n, out) => {
    const { result, rework } = await run(await wt(FAIL), {
      maxReworkRounds: 1,
      diffBase: BASE,
      runCheckers: async () => summary(out),
      runBaseline: baselineAll('clean-on-base'),
    });
    expect(rework()?.cause).toBe('config');
    expect(result.environment).toBeUndefined();
  });

  it('includes the round-1 full-output log and the base log dir in logPaths (#1928)', async () => {
    const logsDir = await setup.worktree('check-env-logs-');
    const { result } = await runWithVerdict('fails-on-base', { logsDir });
    const paths = result.environment?.logPaths ?? [];
    expect(paths.some((p) => p.startsWith(join(logsDir, 'issue-77', 'check-r0')))).toBe(true);
    expect(paths).toContain(join(logsDir, 'issue-77', 'check-base'));
  });

  it('environment wins over a matching priorFailureSignature (#1928)', async () => {
    const first = await runWithVerdict('fails-on-base');
    const { result, of } = await runWithVerdict('fails-on-base', {
      priorFailureSignature: first.result.failureSignature,
    });
    expect(of('held')).toHaveLength(0);
    expect(result.crossRunStuck).toBeUndefined();
    expect(result.environment).toBeDefined();
  });

  it('keeps factory-fault when the base is clean', async () => {
    const { reworks } = await runWithVerdict('clean-on-base');
    expect(reworks.length).toBeGreaterThan(0);
    expect(reworks.every((r) => r.cause === 'factory-fault')).toBe(true);
  });

  it('environmentLogPaths collects deduped FAIL full-output paths and appends the base dir', () => {
    const s = summary(
      fail('tests', 'exit 1\nfull output: /logs/a.log'),
      fail('lint', 'x\nfull output: /logs/b.log\nfull output: /logs/a.log'),
      pass('types', 'full output: /logs/pass.log'),
    );
    expect(environmentLogPaths(s, '/logs/check-base')).toEqual(['/logs/a.log', '/logs/b.log', '/logs/check-base']);
    expect(environmentLogPaths(s, undefined)).toEqual(['/logs/a.log', '/logs/b.log']);
  });

  it('renderEnvironmentReleaseComment renders checkers, SHA, paths and the red-base wait (#1928, #3851)', () => {
    const failure: EnvironmentFailure = {
      baseSha: 'abc1234567890def',
      failingChecks: ['tests', 'lint'],
      cause: 'environment',
      logPaths: ['/logs/a.log', '/logs/check-base'],
    };
    const body = renderEnvironmentReleaseComment(failure);
    for (const needle of ['`tests`', '`lint`', 'abc1234567890def', '/logs/a.log', '/logs/check-base']) {
      expect(body).toContain(needle);
    }
    expect(body).not.toContain('No log paths were recorded');
    expect(body).not.toContain('waiting on a red base');
    const empty = { ...failure, logPaths: [] };
    expect(renderEnvironmentReleaseComment(empty)).toContain('No log paths were recorded (logsDir not set).');
    const local = renderEnvironmentReleaseComment({ ...empty, confirmedLocally: true });
    expect(local).toContain('waiting on a red base');
    expect(local).toContain('abc1234567890def');
  });
});

describe('checkPhase baseline (#1925)', () => {
  const cleanReport = (baseSha: string): BaselineReport => ({
    baseSha,
    checkers: [{ checker: 'compile', verdict: 'clean-on-base', baseResult: 'PASS' }],
  });
  const compileRun = async (opts: Partial<Opts> = {}) =>
    run(await wt(COMPILE_FAIL), { autoRework: false, diffBase: BASE, ...opts });

  it('does not call the baseline when round 1 passes', async () => {
    let calls = 0;
    const { result } = await run(await wt(PASS), {
      diffBase: 'abc12345',
      runBaseline: async (o) => (calls++, cleanReport(o.baseSha)),
    });
    expect(calls).toBe(0);
    expect(result.baseline).toBeUndefined();
  });

  it('reports a clean base without changing the outcome', async () => {
    const w = await wt(COMPILE_FAIL);
    const without = await run(w, { autoRework: false });
    const calls: any[] = [];
    const { result, of } = await run(w, {
      autoRework: false,
      diffBase: BASE,
      runBaseline: async (o) => (calls.push(o), cleanReport(o.baseSha)),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ baseSha: BASE, laneWorktree: w.worktree });
    expect(calls[0].ctx.env).toBeDefined();
    expect(result.baseline).toEqual(cleanReport(BASE));
    expect(result.passed).toBe(without.result.passed);
    expect(result.reworkRounds).toBe(without.result.reworkRounds);
    expect(result.failureSignature).toBe(without.result.failureSignature);
    expect(of('check').some(([, m]) => m.includes('clean on base'))).toBe(true);
  });

  it.each<[Omit<BaselineReport['checkers'][number], 'checker'>, string]>([
    [
      { verdict: 'fails-on-base', sharedFailingTests: ['a'], newFailingTests: ['b'] },
      'compile also fails on base (1 shared, 1 new failing tests)',
    ],
    [{ verdict: 'clean-on-base', cached: true }, 'compile clean on base (cached)'],
  ])('logs the baseline verdict %#', async (entry, expected) => {
    const { of } = await compileRun({
      runBaseline: async (o) => ({ baseSha: o.baseSha, checkers: [{ checker: 'compile', ...entry }] }),
    });
    expect(of('check').some(([, m]) => m.includes(expected))).toBe(true);
  });

  it('passes a BaselineCache only when baselineCachePath is set (#1926)', async () => {
    const w = await wt(COMPILE_FAIL);
    const caches: unknown[] = [];
    const runBaseline = async (o: any) => (caches.push(o.cache), cleanReport(o.baseSha));
    await run(w, { autoRework: false, diffBase: BASE, runBaseline });
    await run(w, { autoRework: false, diffBase: BASE, runBaseline, baselineCachePath: join(w.worktree, 'bc.json') });
    expect(caches[0]).toBeUndefined();
    expect(caches[1]).toBeInstanceOf(BaselineCache);
  });

  it('runs the baseline once even when rework rounds happen', async () => {
    let calls = 0;
    const { result } = await compileRun({
      autoRework: true,
      maxReworkRounds: 2,
      runBaseline: async (o) => (calls++, cleanReport(o.baseSha)),
    });
    expect(result.reworkRounds).toBeGreaterThan(0);
    expect(calls).toBe(1);
  });

  it('survives a rejecting baseline and records the error', async () => {
    const { result } = await compileRun({ runBaseline: async () => Promise.reject(new Error('boom')) });
    expect(result.passed).toBe(false);
    expect(result.baseline?.error).toBe('boom');
  });

  it('skips the baseline when diffBase is undefined', async () => {
    let calls = 0;
    const { result, msgs } = await run(await wt(COMPILE_FAIL), {
      autoRework: false,
      runBaseline: async (o) => (calls++, cleanReport(o.baseSha)),
    });
    expect(calls).toBe(0);
    expect(result.baseline).toBeUndefined();
    expect(msgs.some((m) => m.includes('baseline skipped'))).toBe(true);
  });
});

describe('checkPhase auto rework', () => {
  it('uses the completed Codex route and model for rework', async () => {
    const { router, stub } = setup.router(codexModels, codexRoutes, { build_codex: [{ output: 'rework complete' }] });
    const { of } = await run(await wt(FAIL), {
      router,
      maxReworkRounds: 1,
      reworkRoute: 'codex',
      reworkModel: 'codex-worker',
    });
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]).toMatchObject({ task: 'build_codex', model: 'codex-worker' });
    expect(of('model-override')).toHaveLength(0);
  });

  it('rework reroutes a non-runnable claude route to the first runnable route and logs why', async () => {
    const stub = new StubModelExecutor({ scripts: { build_codex: [{ output: 'rework complete' }] } });
    const router = Object.assign(Object.create(new ModelRouter(codexModels, codexRoutes, false, stub)), {
      resolveAll: (task: string) => (task === 'build_codex' ? ['codex-worker'] : []),
    }) as ModelRouter;
    const { of } = await run(await wt(FAIL), { router, maxReworkRounds: 1, reworkModel: 'claude-something' });
    expect(stub.calls[0]).toMatchObject({ task: 'build_codex', model: 'codex-worker' });
    expect(of('model-override')[0]?.[1]).toContain('no runnable model');
    expect(of('model-override')[0]?.[1]).toContain('rerouting to codex');
  });

  it('threads the per-run id into the rework worker env (#1910)', async () => {
    const envs: unknown[] = [];
    await run(await wt(FAIL, { 'App.sln': '' }), {
      router: fakeRouter((_t: string, _p: string, options: { env?: unknown }) => envs.push(options.env)),
      maxReworkRounds: 1,
      runId: 'r1',
    });
    expect(envs).toHaveLength(1);
    expect(envs[0]).toMatchObject({ SharedCompilationId: 'factory-r1', MSBUILDDISABLENODEREUSE: '1' });
  });

  it.each([true, false])('parks before rework when the worker diff is empty (remote: %s)', async (withRemote) => {
    const { w, baseSha } = await gitWt(withRemote);
    const { result, stub, logs } = await run(w, withRemote ? {} : { diffBase: baseSha });
    expect(result.passed).toBe(false);
    expect(result.reworkRounds).toBe(0);
    expect(result.failureSignature).toContain('worker_output:worker produced no diff');
    expect(stub.calls).toHaveLength(0);
    expect(logs).toContainEqual(['fail', 'worker produced no implementation diff — parking before rework', undefined]);
  });

  it.each([
    [{ autoRework: false }, 0],
    [{ maxReworkRounds: 1 }, 1],
  ] as const)('honours rework settings %o', async (opts, rounds) => {
    const { result, stub } = await run(await wt(FAIL), opts);
    expect(result.passed).toBe(false);
    expect(result.reworkRounds).toBe(rounds);
    expect(stub.calls).toHaveLength(rounds);
  });

  it('defaults to two rework rounds and emits one stuck event on repeated failures', async () => {
    const { result, stub, of } = await run(await wt(FAIL));
    expect(result.passed).toBe(false);
    expect(result.reworkRounds).toBe(2);
    expect(stub.calls).toHaveLength(2);
    expect(result.stuck).toBe(true);
    expect(of('stuck')).toHaveLength(1);
    const rework = of('stuck')[0]?.[2]?.rework as ReworkInfo;
    expect(rework).toMatchObject({ stuck: true, cause: 'factory-fault' });
    expect(rework.failingChecks.length).toBeGreaterThan(0);
  });

  it("writes each round's failing checker output under logsDir and points the rework prompt at it", async () => {
    const logsDir = await setup.worktree('check-phase-logs-');
    const { result, stub } = await run(await wt(FAIL), { maxReworkRounds: 1, logsDir });
    const round0 = join(logsDir, 'issue-77', 'check-r0', 'tests-npm-test.log');
    const round1 = join(logsDir, 'issue-77', 'check-r1', 'tests-npm-test.log');
    await expect(readFile(round0, 'utf8')).resolves.toContain('$ npm test');
    await expect(readFile(round1, 'utf8')).resolves.toContain('$ npm test');
    expect(stub.calls[0]?.prompt).toContain(`full output: ${round0}`);
    expect(stub.calls[0]?.prompt).toContain('read that file first');
    expect(result.summary.results.find((r) => r.checker === 'tests')?.details).toContain(`full output: ${round1}`);
  });

  it('captures .NET failed-test identifiers in the rework event', async () => {
    const { rework } = await run(
      await wt({ test: `node -e "console.log('failed Ns.ClassTests.ShouldWork (46ms)'); process.exit(1)"` }),
      { maxReworkRounds: 1 },
    );
    expect(rework()?.failingTests).toEqual(['Ns.ClassTests.ShouldWork']);
  });

  it("skips the rework loop and reports crossRunStuck when round one matches a prior run's signature (#740)", async () => {
    const prior = await run(await wt(FAIL), { maxReworkRounds: 1 });
    expect(prior.result.failureSignature).toBeDefined();
    const { result, stub, of } = await run(await wt(FAIL), {
      priorFailureSignature: prior.result.failureSignature,
    });
    expect(result).toMatchObject({ passed: false, stuck: true, crossRunStuck: true, reworkRounds: 0 });
    expect(stub.calls).toHaveLength(0);
    expect(of('held')).toHaveLength(1);
    const held = of('held')[0]?.[2]?.rework as ReworkInfo;
    expect(held).toMatchObject({ round: 0, stuck: true });
    expect(held.failingChecks.length).toBeGreaterThan(0);
  });

  it("runs the normal rework loop when priorFailureSignature does not match this run's failure (#740)", async () => {
    const { result, stub } = await run(await wt(FAIL), { priorFailureSignature: 'a-signature-not-produced' });
    expect(result.crossRunStuck).toBeFalsy();
    expect(result.reworkRounds).toBeGreaterThan(0);
    expect(stub.calls.length).toBeGreaterThan(0);
  });

  it('emits a rework event carrying structured cause metadata', async () => {
    const { rework } = await captureRework();
    expect(rework()).toMatchObject({ round: 1, cause: 'factory-fault' });
    expect(rework()?.failingChecks.length).toBeGreaterThan(0);
  });

  it('captures bounded test identifiers and output in rework and stuck events', async () => {
    const diagnostic = 'diagnostic output '.repeat(100);
    const { rework } = await run(
      await wt({
        test: `node -e "console.error('FAIL  src/phases/build.test.ts > buildPhase > uses the Codex route\\nnot ok 2 - reports the fallback warning\\nFAIL  restores the inherited environment\\nFAIL  fourth identifier is excluded\\n${diagnostic}'); process.exit(1)"`,
      }),
    );
    expect(rework()).toMatchObject({
      cause: 'factory-fault',
      failingTests: [
        'src/phases/build.test.ts > buildPhase > uses the Codex route',
        'reports the fallback warning',
        'restores the inherited environment',
      ],
    });
    expect(rework()?.failureOutput).toContain('FAIL  src/phases/build.test.ts > buildPhase > uses the Codex route');
    expect(rework()?.failureOutput?.length).toBeLessThanOrEqual(400);
    expect(rework('stuck')?.failingTests).toEqual(rework()?.failingTests);
    expect(rework('stuck')?.failureOutput).toBe(rework()?.failureOutput);
  });

  it('does not invent test evidence for non-test checker failures', async () => {
    const { rework } = await run(await wt({ test: 'exit 0', lint: 'exit 1' }));
    expect(rework()).toMatchObject({ cause: 'factory-fault', failingChecks: ['lint'] });
    expect(rework()?.failingTests).toBeUndefined();
    expect(rework()?.failureOutput).toBeUndefined();
  });

  it('classifies the rework cause as direction-change when steering was applied', async () => {
    const { rework } = await run(await wt(FAIL), {
      drainSteering: () => ({
        messages: [{ id: 'steer-1', issue: 77, text: 'change the spec', queuedAt: '2026-01-01T00:00:00.000Z' }],
        attachments: [],
      }),
    });
    expect(rework()?.cause).toBe('direction-change');
  });

  it.each<[string, Script, Partial<Opts>]>([
    ['the rework worker fails over', [{ fail: 'timeout' }, { output: 'rework complete' }], {}],
    ['a failed rework run recorded a model switch', [{ fail: 'timeout' }, { fail: 'timeout' }], { maxReworkRounds: 1 }],
  ])('emits a structured failover event when %s', async (_n, steps, opts) => {
    const { logs } = await run(await wt(FAIL), { router: scriptedRouter(twoModels, steps), ...opts });
    expect(logs).toContainEqual(['failover', expect.stringContaining('timeout'), { failoverReason: 'timeout' }]);
    if (opts.maxReworkRounds) expect(logs.some(([t]) => t === 'rework_model_failed')).toBe(true);
  });

  it('classifies local auth router exhaustion as external and never produces a false stuck', async () => {
    const steps: Script = [{ fail: 'local_auth' }, { fail: 'local_auth' }, { fail: 'local_auth' }];
    const { result, of } = await run(await wt(FAIL), { router: scriptedRouter(models, steps) });
    const failed = of('rework_model_failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0][1]).toContain('local_auth');
    expect(failed[0][2]).toEqual({ failoverReason: 'local_auth' });
    expect(of('rework').length).toBeGreaterThan(0);
    for (const call of of('rework')) expect(call[2]?.rework?.cause).toBe('external');
    expect(of('stuck')).toHaveLength(0);
    expect(result.stuck).toBeFalsy();
    expect(result.reworkRounds).toBe(3);
  });

  it('classifies a non-external router exhaustion reason as factory-fault', async () => {
    const { of, rework } = await run(await wt(FAIL), {
      router: scriptedRouter(models, [{ fail: 'error' }, { fail: 'error' }]),
      maxReworkRounds: 1,
    });
    expect(of('rework_model_failed')[0]?.[2]).toEqual({ failoverReason: 'error' });
    expect(rework()?.cause).toBe('factory-fault');
  });

  it('omits the detail suffix from the rework failover log when the failed attempt carries no detail', async () => {
    const router = fakeRouter(undefined, [
      { model: 'first-model', reason: 'timeout', ok: false },
      { model: 'stub-model', reason: null, ok: true },
    ]);
    const { of } = await run(await wt(FAIL), { router });
    expect(of('failover').map(([, m]) => m)).toContain('first-model failed (timeout) — failed over');
  });
});

describe('checkPhase router options and checker ctx', () => {
  let prevFactoryHeadless: string | undefined;
  beforeEach(() => {
    prevFactoryHeadless = process.env.FACTORY_HEADLESS;
    delete process.env.FACTORY_HEADLESS;
  });
  afterEach(() => {
    if (prevFactoryHeadless === undefined) delete process.env.FACTORY_HEADLESS;
    else process.env.FACTORY_HEADLESS = prevFactoryHeadless;
  });

  it('forwards sandbox, onSandboxEvent, onPgid and buildTimeoutSeconds to router.run', async () => {
    const sandbox: SandboxPolicy = {
      runtime: 'firejail',
      worktree: '/w',
      writablePaths: ['/w'],
      writableFilePrefixes: [],
      allowHosts: [],
      cpuMs: 300_000,
      memMb: 4096,
    };
    const onPgid = () => {};
    const { captured, logs } = await captureRework({ sandbox, onPgid, buildTimeoutSeconds: 1234 });
    expect(captured[0]).toMatchObject({ sandbox, onPgid, retryCause: 'checker', timeoutSeconds: 1234 });
    captured[0].onSandboxEvent('resource_limit', 'cpu time limit exceeded');
    expect(logs).toContainEqual(['resource_limit', 'cpu time limit exceeded', undefined]);
  });

  const headless = { FACTORY_HEADLESS: '1', PLAYWRIGHT_HEADLESS: '1' };
  const port = { PORT: '3142', FACTORY_APP_PORT: '3142' };
  it.each<[Partial<Opts>, Record<string, string>]>([
    [{ appPort: 3142 }, { ...headless, ...port, FACTORY_BASE_URL: 'http://127.0.0.1:3142' }],
    [
      { appPort: 3142, appBaseUrl: 'http://ship-it-101.factory.localhost' },
      { ...headless, ...port, FACTORY_BASE_URL: 'http://ship-it-101.factory.localhost' },
    ],
    [{}, headless],
  ])('puts the lane env in the rework router.run options for %o', async (opts, env) => {
    const { captured } = await captureRework(opts);
    expect(captured[0].env).toEqual(env);
  });

  it('forwards parentBaseRef, diffBase and sandbox to the checker ctx (#2716)', async () => {
    const seen: any[] = [];
    const runCheckers = async (ctx: any) => (seen.push(ctx), summary());
    const sandbox = { runtime: 'none' } as SandboxPolicy;
    const base = { router: {} as any, runCheckers };
    await run(await wt(PASS), { ...base, diffBase: BASE, parentBaseRef: 'slice-1', sandbox });
    expect(seen.length).toBeGreaterThan(0);
    for (const ctx of seen) expect(ctx).toMatchObject({ parentBaseRef: 'slice-1', diffBase: BASE, sandbox });
    seen.length = 0;
    await run(await wt(PASS), base);
    expect(seen.length).toBeGreaterThan(0);
    for (const ctx of seen) expect(ctx.parentBaseRef).toBeUndefined();
  });

  it('threads testsTimeoutSeconds into the checker context (#2299)', async () => {
    let seen: number | undefined;
    await run(await wt(), {
      testsTimeoutSeconds: 1200,
      runCheckers: async (ctx) => ((seen = ctx.testsTimeoutSeconds), summary(pass('tests', 'ok'))),
    });
    expect(seen).toBe(1200);
  });

  it('threads the lane env into checker commands only when appPort is set', async () => {
    const check =
      "process.env.PORT === '3142' && process.env.FACTORY_APP_PORT === '3142' && process.env.FACTORY_BASE_URL === 'http://127.0.0.1:3142'";
    const scripts = { test: `node -e "process.exit(${check} ? 0 : 1)"` };
    const withPort = await run(await wt(scripts), { appPort: 3142, autoRework: false });
    expect(withPort.result.passed).toBe(true);
    expect(withPort.stub.calls).toHaveLength(0);
    const without = await run(await wt(scripts), { autoRework: false });
    expect(without.result.passed).toBe(false);
    expect(without.result.summary.results.find((r) => r.checker === 'tests')?.result).toBe('FAIL');
  });

  it.each<[Record<string, string>, Partial<Opts>, string[] | undefined]>([
    [{ 'playwright.config.ts': 'export default {};\n' }, {}, ['playwright.config.ts', 'collide']],
    [{ 'package.json': JSON.stringify({ scripts: { e2e: 'playwright test' } }) }, {}, ["package.json script 'e2e'"]],
    [{ 'playwright.config.ts': 'export default {};\n' }, { appPort: 3142 }, undefined],
    [{ 'package.json': JSON.stringify({ scripts: FAIL }) }, {}, undefined],
    [{ 'package.json': JSON.stringify({ scripts: { e2e: true } }) }, {}, undefined],
    [{ 'package.json': 'null' }, {}, undefined],
  ])('environment_warning for %o with %o', async (files, opts, needles) => {
    const { of } = await run(await wt(undefined, files), { autoRework: false, ...opts });
    const warning = of('environment_warning')[0]?.[1];
    if (!needles) expect(warning).toBeUndefined();
    for (const n of needles ?? []) expect(warning).toContain(n);
  });
});

describe('checkPhase frozen evidence plan', () => {
  const passingCheckers = summary(pass('compile', 'ok'));
  const restricted: Constitution = {
    product: 'restricted',
    version: 1,
    checkers: ['compile'],
    body: '',
    path: '',
    source: 'bundled',
  };
  const evidenceResult = (entry: { claim: string; kind: string }, status: 'PASS' | 'FAIL' | 'SKIP', reason: string) =>
    ({ claim: entry.claim, kind: entry.kind, status, reason }) as EvidencePlanResult;
  const evidenceOf = (s: CheckSummary) => s.results.find((r) => r.checker === 'evidence_plan');
  const pack = (issue: number, checkSummary: CheckSummary) =>
    renderEvidencePack({ issue: workKeyFromIssue(issue), checkSummary, events: [], logFiles: [] });

  it('evidence-plan step sends a failing planned command to rework', async () => {
    const w = await evidenceWt(3264, [
      { kind: 'command', claim: 'AC-3264 command proof', command: 'test', passWhen: 'passes' },
    ]);
    const prompts: string[] = [];
    let evidenceCalls = 0;
    const { result } = await run(w, {
      router: fakeRouter((_r: string, prompt: string) => prompts.push(prompt)),
      runCheckers: async () => passingCheckers,
      runEvidence: async (entries) => {
        evidenceCalls++;
        const entry = entries![0]!;
        return [
          evidenceCalls === 1
            ? { ...evidenceResult(entry, 'FAIL', 'exited with code 1'), outputTail: 'boom' }
            : evidenceResult(entry, 'PASS', 'exited with code 0'),
        ];
      },
    });
    expect(result.passed).toBe(true);
    expect(evidenceCalls).toBe(2);
    for (const needle of ['AC-3264 command proof', 'command', 'exited with code 1', 'boom']) {
      expect(prompts[0]).toContain(needle);
    }
    expect(evidenceOf(result.summary)?.evidencePlanResults?.[0]?.status).toBe('PASS');
  });

  it('evidence-plan step records passing entries for the evidence pack', async () => {
    const { result } = await run(await evidenceWt(3265), {
      router: {} as ModelRouter,
      constitution: restricted,
      autoRework: false,
      runCheckers: async () => passingCheckers,
      runEvidence: async (entries) => entries!.map((e) => evidenceResult(e, 'PASS', 'proof passed')),
    });
    const markdown = pack(3265, result.summary);
    expect(result.passed).toBe(true);
    expect(evidenceOf(result.summary)?.result).toBe('PASS');
    expect(markdown).toContain('Evidence plan');
    expect(markdown).toContain('AC-3265 passed claim [command] PASS: proof passed');
    expect(markdown).toContain('AC-3265 second claim [none] PASS: proof passed');
  });

  it.each<[string, () => Promise<Worktree>, Partial<Opts>, Partial<Result>]>([
    [
      'a red checker',
      () => evidenceWt(3267),
      { runCheckers: async () => summary(fail('lint', 'red')) },
      { result: 'SKIP', details: 'other checkers failed' },
    ],
    [
      'an absent plan',
      () => wt(PASS),
      { runCheckers: async () => summary() },
      { details: 'no evidencePlan in design artifact' },
    ],
    [
      'a constitution opt-out',
      () => evidenceWt(3271),
      { runCheckers: async () => passingCheckers, constitution: { ...restricted, disableEvidencePlan: true } },
      { result: 'SKIP', details: 'disabled by constitution' },
    ],
  ])('evidence-plan step never invokes the runner for %s', async (_n, makeWt, opts, expected) => {
    let calls = 0;
    const { result } = await run(await makeWt(), {
      router: {} as ModelRouter,
      autoRework: false,
      runEvidence: async () => (calls++, []),
      ...opts,
    });
    expect(calls).toBe(0);
    expect(evidenceOf(result.summary)).toMatchObject(expected);
  });

  it('evidence-plan step records only-SKIP outcomes without failing CHECK', async () => {
    const w = await evidenceWt(3268, [
      { kind: 'command', claim: 'AC-3268 command claim', command: 'test', passWhen: 'passes' },
      { kind: 'screenshot', claim: 'AC-3268 screenshot claim', route: '/settings' },
      { kind: 'none', claim: 'AC-3268 manual claim', reason: 'manual review' },
    ]);
    const reasons = ['not allowlisted', 'screenshot: route /settings needs the app (#3253)', 'none: manual review'];
    const { result } = await run(w, {
      router: {} as ModelRouter,
      autoRework: false,
      runCheckers: async () => passingCheckers,
      runEvidence: async (entries) => entries!.map((e, i) => evidenceResult(e, 'SKIP', reasons[i]!)),
    });
    const markdown = pack(3268, result.summary);
    expect(result.passed).toBe(true);
    expect(result.summary.failures).toBe(0);
    const evidence = evidenceOf(result.summary);
    expect(evidence?.result).toBe('SKIP');
    for (const [index, claim, kind] of [
      [0, 'AC-3268 command claim', 'command'],
      [1, 'AC-3268 screenshot claim', 'screenshot'],
      [2, 'AC-3268 manual claim', 'none'],
    ] as const) {
      const line = `${claim} [${kind}] SKIP: ${reasons[index]}`;
      expect(evidence?.details).toContain(line);
      expect(markdown).toContain(line);
    }
  });

  it('does not baseline or exempt an evidence failure when diffBase is set', async () => {
    let baselineRuns = 0;
    const { result } = await run(await evidenceWt(3270), {
      router: {} as ModelRouter,
      diffBase: 'abc123',
      autoRework: false,
      runCheckers: async () => summary(),
      runBaseline: (async () => Promise.reject(new Error(`no baseline ${++baselineRuns}`))) as never,
      runEvidence: async (entries) => entries!.map((e) => evidenceResult(e, 'FAIL', 'proof failed')),
    });
    expect(baselineRuns).toBe(0);
    expect(result.baseline).toBeUndefined();
    expect(result.passed).toBe(false);
  });
});

describe('checkPhase success paths', () => {
  it('passes without rework when all checkers pass, calling onActivity around every checker (#1326)', async () => {
    let activityCalls = 0;
    const { result, stub, logs } = await run(await wt(PASS), { onActivity: () => void activityCalls++ });
    expect(result).toMatchObject({ passed: true, reworkRounds: 0 });
    expect(result.summary.failures).toBe(0);
    expect(stub.calls).toHaveLength(0);
    expect(logs).toContainEqual(['check', 'All checkers passed (6 skipped)', undefined]);
    expect(activityCalls).toBe(result.summary.total * 2);
  });

  it('passes with a skipped tests checker when the worktree has no test command', async () => {
    const { result, stub, logs, msgs } = await run(await wt());
    expect(result.passed).toBe(true);
    expect(stub.calls).toHaveLength(0);
    expect(logs.some(([t, m]) => t === 'check' && m.startsWith('SKIPPED: tests'))).toBe(true);
    expect(msgs.find((m) => m.startsWith('Nothing was built or tested — '))).toContain('checkers ran');
    expect(msgs.some((m) => m.includes('All checkers passed'))).toBe(false);
  });

  it('fails the tests checker when requireTests is true and the worktree has no test command', async () => {
    const w = await wt();
    const constitution: Constitution = {
      product: 'strict-app',
      version: 1,
      checkers: [],
      requireTests: true,
      body: 'Strict standards body.',
      path: w.worktree,
      source: 'bundled',
    };
    const { result, logs } = await run(w, { constitution, autoRework: false });
    expect(result.passed).toBe(false);
    const tests = result.summary.results.find((r) => r.checker === 'tests');
    expect(tests?.result).toBe('FAIL');
    expect(tests?.details).toContain('no verification command was run');
    expect(logs.some(([t, m]) => t === 'check' && m.startsWith('FAILED: tests — '))).toBe(true);
  });

  it('exits the rework loop early once a round repairs the failing check', async () => {
    const { router, stub } = setup.router(models, routes, {
      build_claude: [
        {
          output: 'fixed the failing test',
          effect: async (ctx) => {
            await writeFile(join(ctx.worktree, 'package.json'), JSON.stringify({ scripts: PASS }));
          },
        },
      ],
    });
    const { result, logs } = await run(await wt(FAIL), { router });
    expect(result).toMatchObject({ passed: true, reworkRounds: 1 });
    expect(stub.calls).toHaveLength(1);
    expect(logs).toContainEqual(['check', 'Rework round 1: 0 failures remaining', undefined]);
    expect(logs).toContainEqual(['check', 'All checkers passed (6 skipped)', undefined]);
  });
});

describe('checkPhase steering', () => {
  it('invokes drainSteering once per rework round', async () => {
    let calls = 0;
    await run(await wt(FAIL), { drainSteering: () => (calls++, { messages: [], attachments: [] }) });
    expect(calls).toBe(2);
  });

  it('applies drained steering to the rework prompt and logs steering_applied', async () => {
    const { prompts, logs } = await captureRework({
      autoRework: true,
      drainSteering: () => ({
        messages: [
          { id: 'steer-1', issue: 100, text: 'focus on the lock file bug', queuedAt: '2026-01-01T00:00:00.000Z' },
        ],
        attachments: [],
      }),
    });
    expect(prompts[0]).toContain('## Operator guidance (steering)');
    expect(prompts[0]).toContain('focus on the lock file bug');
    expect(logs.some(([t, m]) => t === 'steering_applied' && m.includes('steer-1'))).toBe(true);
  });

  it.each([
    ['no drainSteering is passed', undefined],
    ['drainSteering returns empty', () => ({ messages: [], attachments: [] })],
  ])('leaves the rework prompt unchanged and logs no steering_applied when %s', async (_name, drainSteering) => {
    const { prompts, of } = await captureRework({ drainSteering });
    expect(prompts[0]).not.toContain('## Operator guidance (steering)');
    expect(of('steering_applied')).toHaveLength(0);
  });
});

describe('checkPhase lifecycle events', () => {
  const runWithBus = async (w: Worktree, issue: number, opts: Partial<Opts> = {}) => {
    const bus = createLifecycleBus();
    const received: any[] = [];
    bus.on((e) => received.push(e));
    await run(w, { issue: workKeyFromIssue(issue), bus, laneId: 'lane-1', ...opts });
    return received;
  };

  it('emits started then done on the success path, validated against the shared schema', async () => {
    const w = await wt(PASS);
    const received = await runWithBus(w, 591);
    expect(received.map((e) => ({ phase: e.phase, status: e.status }))).toEqual([
      { phase: 'check', status: 'started' },
      { phase: 'check', status: 'done' },
    ]);
    for (const event of received) {
      expect(event).toMatchObject({ laneId: 'lane-1', issueId: '591', worktreePath: w.worktree });
      expect(() => LaneLifecycleEventSchema.parse(event)).not.toThrow();
    }
  });

  it('emits started then failed on the failure path, with a non-empty detail', async () => {
    const received = await runWithBus(await wt(FAIL), 592, { autoRework: false });
    expect(received.map((e) => e.status)).toEqual(['started', 'failed']);
    expect(received[1].detail.length).toBeGreaterThan(0);
  });
});

describe('checkPhase with lens_review signatures', () => {
  const lensRun = async (detailsFor: (n: number) => string) => {
    let n = 0;
    return run(await wt(), { runCheckers: async () => summary(fail(LENS_REVIEW_CHECKER, detailsFor(++n))) });
  };

  it('treats reworded findings at the same refs as stuck', async () => {
    const { result, of } = await lensRun(
      (n) => `src/a.ts:12 — wording v${n}. Failure scenario: s${n} (lenses: security)`,
    );
    expect(result).toMatchObject({ stuck: true, reworkRounds: 2, passed: false });
    expect(of('stuck')).toHaveLength(1);
    expect(result.summary.results[0]?.details).toContain('src/a.ts:12');
    expect(of('fail')[0]?.[1]).toContain('src/a.ts:12');
  });

  it('caps at MAX_REWORK_ROUNDS when refs keep changing', async () => {
    const { result, of } = await lensRun((n) => `src/a.ts:${n} — w. Failure scenario: s (lenses: security)`);
    expect(result).toMatchObject({ stuck: false, reworkRounds: 3, passed: false });
    expect(of('fail')[0]?.[1]).toContain('remaining showstoppers');
    expect(of('fail')[0]?.[1]).toContain('src/a.ts:4');
  });

  it('never exceeds the cap with constant wording', async () => {
    const { result } = await lensRun(() => 'src/a.ts:12 — same. Failure scenario: s (lenses: security)');
    expect(result.reworkRounds).toBeLessThanOrEqual(3);
  });
});

describe('flaky re-run verdict (#2301, #2302)', () => {
  const okResult = {
    command: ['npm', 'test'],
    stdout: '',
    stderr: '',
    exitCode: 0,
    killed: false,
    timedOut: false,
    ok: true,
  };
  const recordRuns = () => {
    const argvs: Array<{ argv: readonly string[]; opts: unknown }> = [];
    const fake = async (argv: readonly string[], opts?: unknown) => argvs.push({ argv, opts }) && okResult;
    return { argvs, fake };
  };
  const flakyRun = async (runCommand: unknown, opts: Partial<Opts>) => {
    const { worktree } = await wt({ test: 'vitest run' });
    return run(
      { worktree, specPath: join(worktree, 'missing.md') },
      {
        issue: workKeyFromIssue(5),
        maxReworkRounds: 1,
        runCommand: runCommand as never,
        ...opts,
      },
    );
  };
  const baseRun = (checkers: string[], verdict: Verdict, runCommand: unknown, extra: Partial<Opts> = {}) =>
    flakyRun(runCommand, {
      diffBase: BASE,
      runCheckers: async () => summary(...checkers.map((c) => fail(c, ' × suite > adds'))),
      runBaseline: baselineAll(verdict),
      ...extra,
    });

  it('continues when the only base-red checker is flaky', async () => {
    const { argvs, fake } = recordRuns();
    const { result, msgs } = await baseRun(['tests'], 'fails-on-base', fake);
    expect(argvs).toHaveLength(1);
    expect(argvs[0]!.argv).toEqual(['npm', 'test', '--', '-t', 'adds', '--no-file-parallelism']);
    expect(argvs[0]!.opts).toMatchObject({ timeoutMs: 600_000 });
    expect(result.flakeRerun?.verdict).toBe('passed');
    expect(result.environment).toBeUndefined();
    expect(result.passed).toBe(true);
    expect(result.summary.failures).toBe(0);
    expect(result.summary.results.find((r) => r.checker === 'tests')).toMatchObject({
      result: 'PASS',
      details: 're-run passed; flaky: adds',
    });
    expect(result.reworkRounds).toBe(0);
    expect(msgs).toContain('flaky re-run: passed (targeted, 1 tests)');
  });

  it('keeps the environment release without tests when lint is also base-red', async () => {
    const { argvs, fake } = recordRuns();
    const { result } = await baseRun(['tests', 'lint'], 'fails-on-base', fake);
    expect(argvs).toHaveLength(1);
    expect(result.passed).toBe(false);
    expect(result.environment?.failingChecks).toEqual(['lint']);
    expect(result.failureSignature).not.toContain('tests:');
    expect(result.flakeRerun?.verdict).toBe('passed');
  });

  it('reports reproduced', async () => {
    const { result } = await baseRun(['tests'], 'fails-on-base', async () => ({ ...okResult, exitCode: 1, ok: false }));
    expect(result.flakeRerun?.verdict).toBe('reproduced');
    expect(result.environment).toBeUndefined();
    expect(result.reworkRounds).toBe(1);
    expect(result.summary.results[0]?.result).toBe('FAIL');
  });

  it('reports not-run when the command throws', async () => {
    const { result, msgs } = await baseRun(['tests'], 'fails-on-base', async () =>
      Promise.reject(new Error('spawn ENOENT')),
    );
    expect(result.flakeRerun).toMatchObject({ verdict: 'not-run', reason: expect.stringContaining('spawn ENOENT') });
    expect(result.environment).toBeUndefined();
    expect(result.summary.results[0]?.result).toBe('FAIL');
    expect(msgs.some((l) => l.startsWith('flaky re-run: not-run') && l.includes('spawn ENOENT'))).toBe(true);
  });

  it('skips the re-run when tests is not failing', async () => {
    const { argvs, fake } = recordRuns();
    const { result } = await baseRun(['lint'], 'fails-on-base', fake);
    expect(argvs).toEqual([]);
    expect(result.flakeRerun).toBeUndefined();
    expect(result.environment).toBeDefined();
  });

  it('re-runs on any tests failure, whatever the base verdict (#4029)', async () => {
    const { argvs, fake } = recordRuns();
    const { result } = await baseRun(['tests'], 'clean-on-base', fake, { maxReworkRounds: 0 });
    expect(argvs).toHaveLength(1);
    expect(result.flakeRerun?.verdict).toBe('passed');
  });

  const formatGate = detectDeterministicGate(
    ' Tests  10 passed (10)\n[warn] src/a.ts\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.',
  )!;
  it.each<[string, NonNullable<Result['deterministicGate']>, string, string]>([
    [
      'deterministic gate failed (coverage threshold); no test failed, so this is not a flake.',
      'coverage threshold',
      'coverage threshold',
      'not a flake',
    ],
    [describeDeterministicGate(formatGate, []), formatGate.kind, 'format', 'Code style issues found in 2 files'],
  ])(
    'skips the re-run and goes straight to rework on a deterministic gate failure (#4263) %#',
    async (details, gate, label, inPrompt) => {
      const { argvs, fake } = recordRuns();
      let verifyRuns = 0;
      const { result, stub, msgs } = await flakyRun(fake, {
        runCheckers: async () => (verifyRuns++, summary({ ...fail('tests', details), deterministicGate: gate })),
      });
      expect(argvs).toEqual([]);
      expect(verifyRuns).toBe(2);
      expect(result.reworkRounds).toBe(1);
      expect(stub.calls[0]?.prompt).toContain(inPrompt);
      expect(result.flakeRerun).toBeUndefined();
      expect(result.passed).toBe(false);
      expect(msgs).toContain(`flaky re-run: skipped — deterministic gate failed (${label})`);
    },
  );
});
