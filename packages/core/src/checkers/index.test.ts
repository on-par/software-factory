import { chmod, mkdir, readFile, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadFactoryConfigForRepo, type ModelsConfig, type RoutesConfig } from '../config/index.js';
import { killProcessGroup } from '../environment/process-groups.js';
import { ConstitutionLoader } from '../constitutions/index.js';
import { ModelRouter } from '../router/index.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import { StubModelExecutor } from '../router/stub.js';
import { recordingLog, sandboxRecordingRouter, type LoggedEvent } from '../test-support/recorders.js';
import type { Constitution } from '../types/index.js';
import type { CommandResult } from '../utils/command-runner.js';
import { createTempWorktrees } from '../test-support/temp-worktree.js';
import {
  accessibilityChecker,
  type CheckerContext,
  compileChecker,
  linksChecker,
  renderCheckerFindings,
  requireRunnableChecker,
  resolveTestsCommand,
  lintChecker,
  isConfigCheckerOutput,
  isUnknownCheckerOutput,
  listBuiltInCheckers,
  runAllCheckers,
  runCustomChecker,
  schemaErrorCheckerOutput,
  summarizeCheckerOutputs,
  testsChecker,
  unfilledPlaceholderCheckerOutput,
  unknownCheckerOutput,
  type WorktreeProbe,
} from './index.js';
import { fileExists, probeWorktree, type PythonTestSurfaceSource } from './probe.js';

const models: ModelsConfig = {
  version: 1,
  models: {
    'stub-model': {
      provider: 'custom',
      tier: 'boss',
      costPerMtokInput: 0,
      costPerMtokOutput: 0,
      contextWindow: 1000,
      capabilities: [],
      envKey: null,
    },
  },
  tiers: { boss: ['stub-model'] },
  failover: { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0 },
  routingRules: {},
};

const routes: RoutesConfig = { version: 1, routes: { check_custom: { tier: 'boss', description: 'stub' } } };

const { makeWorktree, cleanup } = createTempWorktrees('checker-test-');

afterEach(async () => {
  await cleanup();
  vi.unstubAllEnvs();
});

function makeContext(worktree: string): CheckerContext {
  return { worktree, specPath: join(worktree, 'no-such-spec.md'), constitutionBody: 'test constitution' };
}

function stubRunner(result: Partial<CommandResult>) {
  const calls: (readonly string[])[] = [];
  const run = async (argv: readonly string[]) => {
    calls.push(argv);
    return { command: argv, stdout: '', stderr: '', exitCode: 1, killed: false, timedOut: false, ok: false, ...result };
  };
  return { run, calls };
}

const PASS_VERDICT = '{"checker":"custom_x","result":"PASS","details":"ok"}';

function makeRouter(output = PASS_VERDICT): { router: ModelRouter; stub: StubModelExecutor } {
  const stub = new StubModelExecutor({ scripts: { check_custom: [{ output }] } });
  return { router: new ModelRouter(models, routes, false, stub), stub };
}

const LANE_ENV = { PORT: '3142', FACTORY_APP_PORT: '3142', FACTORY_BASE_URL: 'http://127.0.0.1:3142' };

function envAssertingPackageJson(scriptKey: string): string {
  const check =
    "process.env.PORT === '3142' && process.env.FACTORY_APP_PORT === '3142' && process.env.FACTORY_BASE_URL === 'http://127.0.0.1:3142'";
  return JSON.stringify({ scripts: { [scriptKey]: `node -e "process.exit(${check} ? 0 : 1)"` } });
}

const exitScript = (name: string, code: number) =>
  JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { [name]: `node -e "process.exit(${code})"` } });
const EMPTY_PKG = '{"name":"fixture","version":"1.0.0"}';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

async function linkTypescript(worktree: string): Promise<void> {
  const binDir = join(worktree, 'node_modules', '.bin');
  await mkdir(binDir, { recursive: true });
  await symlink(join(repoRoot, 'node_modules', 'typescript'), join(worktree, 'node_modules', 'typescript'), 'dir');
  await symlink(join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), join(binDir, 'tsc'), 'file');
}

type Verdict = 'PASS' | 'FAIL' | 'SKIP';
const NO_BUILD = /^no build system detected \(no checks\.build in .*\) — skipped$/;
const BAD_CARGO = 'this is not [[[ valid cargo manifest';

describe('compileChecker', () => {
  it.each<[string, Record<string, string>, Verdict, string | RegExp]>([
    ['npm run build succeeds', { 'package.json': exitScript('build', 0) }, 'PASS', 'npm run build: OK'],
    ['npm run build fails', { 'package.json': exitScript('build', 1) }, 'FAIL', 'npm run build failed'],
    ['nothing is detected', {}, 'SKIP', NO_BUILD],
    ['package.json is malformed', { 'package.json': '{not json' }, 'FAIL', 'unexpected checker error'],
    ['make fails', { Makefile: 'all:\n\texit 1\n' }, 'FAIL', 'make failed'],
    ['make succeeds', { Makefile: 'all:\n\t@true\n' }, 'PASS', 'make: OK'],
    ['cargo build fails', { 'Cargo.toml': BAD_CARGO }, 'FAIL', 'cargo build failed'],
    ['package.json has no build script', { 'package.json': EMPTY_PKG }, 'SKIP', NO_BUILD],
    [
      'make and cargo both exist (make wins)',
      { Makefile: 'all:\n\texit 1\n', 'Cargo.toml': BAD_CARGO },
      'FAIL',
      'make failed',
    ],
    ['ctx.env is forwarded to npm run build', { 'package.json': envAssertingPackageJson('build') }, 'PASS', ''],
  ])('reports when %s', { timeout: 30000 }, async (_label, files, verdict, details) => {
    const result = await compileChecker({ ...makeContext(await makeWorktree(files)), env: LANE_ENV });
    expect(result.result).toBe(verdict);
    expect(result.details).toMatch(details);
  });

  it('forwards ctx.onPgid to npm run build', { timeout: 30000 }, async () => {
    const worktree = await makeWorktree({ 'package.json': JSON.stringify({ scripts: { build: 'true' } }) });
    const pgids: number[] = [];
    const result = await compileChecker({ ...makeContext(worktree), onPgid: (pgid) => pgids.push(pgid) });
    expect(result.result).toBe('PASS');
    expect(pgids).toEqual([expect.any(Number)]);
  });
});

describe.each([
  ['compileChecker', compileChecker],
  ['testsChecker', testsChecker],
])('%s on an unreadable package.json', (_name, checker) => {
  it('fails closed', async () => {
    const worktree = await makeWorktree();
    await mkdir(join(worktree, 'package.json'));
    const result = await checker(makeContext(worktree));
    expect(result.result).toBe('FAIL');
    expect(result.details).toContain('unexpected checker error');
  });
});

describe('testsChecker', () => {
  it('skips without a test command, and fails naming requireTests when tests are required', async () => {
    const worktree = await makeWorktree({ 'package.json': EMPTY_PKG });
    const skipped = await testsChecker(makeContext(worktree));
    expect(skipped.result).toBe('SKIP');
    expect(skipped.details).toContain('no verification command was run');
    const required = await testsChecker({ ...makeContext(worktree), testsRequired: true });
    expect(required.result).toBe('FAIL');
    for (const part of ['requireTests', 'no verification command was run', 'pytest']) {
      expect(required.details).toContain(part);
    }
  });

  describe('timeout (#2299)', () => {
    function timingRunner(result: Partial<CommandResult>) {
      const timeouts: (number | undefined)[] = [];
      const run = async (argv: readonly string[], opts?: { timeoutMs?: number }) => {
        timeouts.push(opts?.timeoutMs);
        return stubRunner(result).run(argv);
      };
      return { run, timeouts };
    }

    it('defaults to 300s and honours testsTimeoutSeconds', async () => {
      const verify = timingRunner({ ok: true, exitCode: 0 });
      await testsChecker({
        ...makeContext(await makeWorktree({ 'scripts/verify.sh': '#!/bin/bash\n' })),
        runCommand: verify.run,
      });
      expect(verify.timeouts).toEqual([300_000]);
      const pytest = timingRunner({ ok: true, exitCode: 0 });
      await testsChecker({
        ...makeContext(await makeWorktree({ 'pytest.ini': '[pytest]\n' })),
        testsTimeoutSeconds: 1200,
        runCommand: pytest.run,
      });
      expect(pytest.timeouts).toEqual([1_200_000]);
    });

    it('leads with the timeout and its length so a kill never reads as a real test failure', async () => {
      const worktree = await makeWorktree({ 'scripts/verify.sh': '#!/bin/bash\n' });
      const { run } = timingRunner({ ok: false, exitCode: -1, killed: true, timedOut: true });
      const result = await testsChecker({ ...makeContext(worktree), testsTimeoutSeconds: 600, runCommand: run });
      expect(result.result).toBe('FAIL');
      expect(result.details).toBe(
        'verify.sh failed: timed out after 600s (raise timeouts.tests_seconds or FACTORY_TESTS_TIMEOUT)',
      );
    });

    it('keeps the partial output after the timeout line', async () => {
      const worktree = await makeWorktree({ 'package.json': JSON.stringify({ scripts: { test: 'vitest' } }) });
      const { run } = timingRunner({ ok: false, exitCode: 1, timedOut: true, stdout: 'building mac target…' });
      const result = await testsChecker({ ...makeContext(worktree), runCommand: run });
      expect(result.details).toMatch(/^npm test failed: timed out after 300s .*\nbuilding mac target…$/);
    });
  });

  it.each<[string, Record<string, string>, Partial<CommandResult>, Verdict, string, string[]]>([
    [
      'pytest cannot run',
      { 'pytest.ini': '[pytest]\n' },
      { stderr: '/usr/bin/python3: No module named pytest' },
      'FAIL',
      'No module named pytest',
      ['python3', '-m', 'pytest'],
    ],
    [
      'the pytest suite hits an import error',
      { 'pytest.ini': '[pytest]\n' },
      { exitCode: 2, stderr: "ImportError: cannot import name 'parse' from 'cfgpipe'" },
      'FAIL',
      'ImportError',
      ['python3', '-m', 'pytest'],
    ],
    [
      'pytest is green',
      { 'pytest.ini': '[pytest]\n' },
      { ok: true, exitCode: 0 },
      'PASS',
      'pytest',
      ['python3', '-m', 'pytest'],
    ],
    [
      'pytest lives in .factory/tests/',
      { '.factory/tests/test_x.py': 'def test_x(): pass\n' },
      { ok: true, exitCode: 0 },
      'PASS',
      'pytest',
      ['python3', '-m', 'pytest', '.factory/tests'],
    ],
  ])('reports when %s', async (_label, files, runResult, verdict, details, argv) => {
    const { run, calls } = stubRunner(runResult);
    const result = await testsChecker({ ...makeContext(await makeWorktree(files)), runCommand: run });
    expect(result.result).toBe(verdict);
    expect(result.details).toContain(details);
    expect(calls[0]).toEqual(argv);
  });

  it('prefers the probe-time pytest surface over re-walking the disk', async () => {
    const worktree = await makeWorktree();
    const probe: WorktreeProbe = {
      ...(await probeWorktree(worktree)),
      pythonTestSurface: { present: true, sources: ['pytest.ini'] },
    };
    const { run } = stubRunner({ ok: true, exitCode: 0 });
    const result = await testsChecker({ ...makeContext(worktree), probe, runCommand: run });
    expect(result.result).toBe('PASS');
    expect(result.details).toContain('pytest');
  });

  it.each<[string, Record<string, string>, Partial<CheckerContext>, Verdict, string]>([
    [
      'verify.sh passes with testsRequired',
      { 'scripts/verify.sh': '#!/bin/bash\nexit 0' },
      { testsRequired: true },
      'PASS',
      'verify.sh',
    ],
    ['verify.sh passes', { 'scripts/verify.sh': '#!/bin/bash\nexit 0' }, {}, 'PASS', 'verify.sh'],
    ['verify.sh fails', { 'scripts/verify.sh': '#!/bin/bash\nexit 1' }, {}, 'FAIL', ''],
    [
      'verify.sh sees ctx.env',
      { 'scripts/verify.sh': '#!/bin/bash\n[ "$PORT" = "3142" ] && exit 0 || exit 1\n' },
      { env: LANE_ENV },
      'PASS',
      '',
    ],
    ['npm test passes', { 'package.json': exitScript('test', 0) }, {}, 'PASS', 'npm test: OK'],
    ['npm test fails', { 'package.json': exitScript('test', 1) }, {}, 'FAIL', 'npm test failed'],
    ['npm test sees ctx.env', { 'package.json': envAssertingPackageJson('test') }, { env: LANE_ENV }, 'PASS', ''],
    ['npm test without ctx.env (no ambient env)', { 'package.json': envAssertingPackageJson('test') }, {}, 'FAIL', ''],
    [
      'the shared package.json overrides the disk',
      { 'package.json': exitScript('test', 1) },
      { packageJson: { scripts: {} } },
      'SKIP',
      'no verification command was run',
    ],
  ])('reports when %s', { timeout: 30000 }, async (_label, files, ctx, verdict, details) => {
    const result = await testsChecker({ ...makeContext(await makeWorktree(files)), ...ctx });
    expect(result.result).toBe(verdict);
    expect(result.details).toContain(details);
  });

  async function verifyFailure(stdout: string, stderr = '') {
    const worktree = await makeWorktree({ 'scripts/verify.sh': '#!/bin/bash\nexit 1' });
    const { run } = stubRunner({ stdout, stderr });
    return testsChecker({ ...makeContext(worktree), runCommand: run });
  }

  it('prefers failed-test evidence over incidental stderr noise from passing CLI error-path tests', async () => {
    const worktree = await makeWorktree({
      'scripts/verify.sh': `#!/bin/bash
cat <<'STDOUT'
 RUN  v4.1.10 /repo

 > packages/core/src/public-api.test.ts (6 tests | 1 failed) 15ms
     x root export exposes exactly the documented public API 10ms

 FAIL  packages/core/src/public-api.test.ts > public API surface (ADR-0004) > root export exposes exactly the documented public API
 AssertionError: expected [ 'ARCHIVED_LABEL' ] to deeply equal [ 'ARCHIVED_LABEL', 'ReworkHistory' ]
STDOUT
echo "error: required option '-a, --approve <approver>' not specified" >&2
exit 1
`,
    });
    const result = await testsChecker(makeContext(worktree));
    expect(result.result).toBe('FAIL');
    expect(result.details).toContain('packages/core/src/public-api.test.ts');
    expect(result.details).toContain('root export exposes exactly the documented public API');
    expect(result.details).not.toMatch(/^verify\.sh failed: error: required option/);
  });

  it('keeps the end of verify.sh output, stripped of CSI and charset-select escapes, when no test runner format is recognized', async () => {
    const esc = String.fromCharCode(27);
    const result = await verifyFailure(
      [
        `${esc}[1m${esc}[38;2;53;206;214m   ___  BANNER  ___${esc}(B${esc}[m`,
        'Verifying Restore',
        ...Array.from({ length: 80 }, (_, i) => `  restored project ${i}`),
        `${esc}[1m${esc}[31mVerification failed during: Lint${esc}(B${esc}[m`,
      ].join('\n'),
    );
    expect(result.result).toBe('FAIL');
    expect(result.details).toContain('Verification failed during: Lint');
    expect(result.details).not.toContain('BANNER');
    expect(result.details).not.toContain(esc);
    expect(result.details.length).toBeLessThanOrEqual('verify.sh failed: '.length + 501);
  });

  it.each([
    [
      '.NET Microsoft.Testing.Platform',
      [
        'failed AgentReadyAssessment.Cli.Tests.HtmlReportRendererTests.ShouldRenderPerfectReport_WhenNoFindings (6ms)',
        '  from /repo/tests/Cli.Tests/bin/Debug/net10.0/Cli.Tests.dll (net10.0|arm64)',
        '  Xunit.MicrosoftTestingPlatform.XunitException: VerifyException : Directory: /repo/tests/Snapshots',
        ...Array.from({ length: 60 }, (_, i) => `  <div>received html line ${i}</div>`),
        'Test run summary: Failed!',
        '  total: 1413',
        '  failed: 3',
      ].join('\n'),
      ['HtmlReportRendererTests.ShouldRenderPerfectReport_WhenNoFindings', 'VerifyException'],
    ],
    [
      '.NET VSTest',
      '  Failed Namespace.Class.ShouldWork [46 ms]\n  Error Message:\n   Assert.Equal() Failure',
      ['ShouldWork'],
    ],
    ['go test', '--- FAIL: TestParse (0.00s)\n    parse_test.go:12: got 1, want 2', ['TestParse']],
    ['pytest', 'FAILED tests/test_parse.py::test_parse - AssertionError: 1 != 2', ['test_parse.py::test_parse']],
  ])('extracts %s failed-test evidence from verify.sh output', async (_runner, failure, identifiers) => {
    const stdout = ['banner line', failure, ...Array.from({ length: 80 }, (_, i) => `trailing noise ${i}`)].join('\n');
    const result = await verifyFailure(stdout);
    expect(result.result).toBe('FAIL');
    for (const id of identifiers) expect(result.details).toContain(id);
    expect(result.details).not.toContain('banner line');
  });

  it("finds failed-test evidence on stderr and ignores npm's echo of the script command", async () => {
    const result = await verifyFailure(
      '\n> fixture@1.0.0 test\n> node -e "console.error(\'FAIL  echoed.test.ts > not output\')"\n',
      `FAIL  real.test.ts > suite > breaks\nAssertionError: nope\n${'diagnostic '.repeat(200)}`,
    );
    expect(result.details).toContain('FAIL  real.test.ts > suite > breaks');
    expect(result.details).toContain('AssertionError: nope');
    expect(result.details).not.toContain('echoed.test.ts');
  });

  it('writes the full command output to outputLogDir and links it after the bounded summary', async () => {
    const worktree = await makeWorktree({ 'scripts/verify.sh': '#!/bin/bash\nexit 1' });
    const outputLogDir = join(worktree, 'logs', 'issue-7', 'check-r0');
    const stdout = `first stdout line\n${'x'.repeat(5000)}\nlast stdout line`;
    const { run } = stubRunner({ stdout, stderr: 'a stderr line', exitCode: 2 });

    const result = await testsChecker({ ...makeContext(worktree), runCommand: run, outputLogDir });

    const logPath = join(outputLogDir, 'tests-verify.sh.log');
    expect(result.result).toBe('FAIL');
    expect(result.details.endsWith(`\nfull output: ${logPath}`)).toBe(true);
    const log = await readFile(logPath, 'utf8');
    for (const part of [
      '$ bash scripts/verify.sh --no-e2e',
      'exit code: 2',
      'first stdout line',
      'last stdout line',
      'a stderr line',
    ]) {
      expect(log).toContain(part);
    }
  });

  it('keeps the FAIL verdict and omits the link when the output log cannot be written', async () => {
    const worktree = await makeWorktree({ 'scripts/verify.sh': '#!/bin/bash\nexit 1', blocker: 'a file, not a dir' });
    const { run } = stubRunner({ stdout: 'boom' });
    const result = await testsChecker({
      ...makeContext(worktree),
      runCommand: run,
      outputLogDir: join(worktree, 'blocker', 'logs'),
    });
    expect(result.result).toBe('FAIL');
    expect(result.details).toBe('verify.sh failed: boom');
  });

  it.each(['ordinary', 'detached', 'supervised'] as const)(
    'keeps the orchestration snapshot out of %s verification subprocesses',
    { timeout: 30000 },
    async (mode) => {
      const snapshot = JSON.stringify({ version: 2, merge: { auto: true } });
      vi.stubEnv('FACTORY_RUN_CONFIG_JSON', snapshot);
      let pgid: number | undefined;
      try {
        const configModule = new URL('../config/index.ts', import.meta.url).href;
        const worktree = await makeWorktree({
          '.factory/config.json': JSON.stringify({ version: 2, merge: { auto: false } }),
          'scripts/verify.sh': `#!/bin/bash
node --import '${import.meta.resolve('tsx')}' verify.mjs
`,
          'verify.mjs': `import assert from 'node:assert/strict';
import { loadFactoryConfigForRepo } from ${JSON.stringify(configModule)};
assert.equal(process.env.FACTORY_RUN_CONFIG_JSON, undefined);
assert.equal(loadFactoryConfigForRepo('.factory/config.json').merge.auto, false);
assert.equal(process.env.PORT, '3142');
assert.equal(process.env.FACTORY_APP_PORT, '3142');
assert.equal(process.env.FACTORY_BASE_URL, 'http://127.0.0.1:3142');
assert.equal(process.env.FACTORY_HEADLESS, '1');
assert.equal(process.env.PLAYWRIGHT_HEADLESS, '1');
assert.ok(process.env.PATH);
`,
        });
        const result = await testsChecker({
          ...makeContext(worktree),
          env: {
            ...LANE_ENV,
            FACTORY_HEADLESS: '1',
            PLAYWRIGHT_HEADLESS: '1',
            ...(mode === 'supervised' ? { FACTORY_DAEMON_GROUPS_FILE: join(worktree, 'groups') } : {}),
          },
          ...(mode === 'ordinary' ? {} : { onPgid: (value: number) => void (pgid = value) }),
        });
        expect(result.result, result.details).toBe('PASS');
        expect(process.env.FACTORY_RUN_CONFIG_JSON).toBe(snapshot);
        expect(loadFactoryConfigForRepo(join(worktree, '.factory/config.json')).merge.auto).toBe(true);
      } finally {
        if (pgid !== undefined) await killProcessGroup(pgid, { graceMs: 20 });
      }
    },
  );

  it("keeps the supervisor's merge flags out of verification subprocesses", { timeout: 30000 }, async () => {
    for (const k of ['FACTORY_MERGE', 'FACTORY_MERGE_ADMIN', 'FACTORY_LOCAL_ONLY', 'FACTORY_SKIP_CI'])
      vi.stubEnv(k, '1');
    const worktree = await makeWorktree({
      'scripts/verify.sh': `#!/bin/bash
[ -z "$FACTORY_MERGE$FACTORY_MERGE_ADMIN$FACTORY_LOCAL_ONLY$FACTORY_SKIP_CI" ] && [ "$PORT" = "3142" ]
`,
    });
    const result = await testsChecker({ ...makeContext(worktree), env: { ...LANE_ENV } });
    expect(result.result, result.details).toBe('PASS');
  });
});

describe('resolveTestsCommand', () => {
  const probeWith = (sources: PythonTestSurfaceSource[] | null): WorktreeProbe => ({
    packageJson: { status: 'loaded', value: { scripts: {} } },
    htmlFiles: [],
    playwrightConfigFiles: [],
    playwrightConfigContents: {},
    scripts: {},
    pythonTestSurface: { present: sources !== null, sources: sources ?? [] },
    lintConfig: null,
  });
  const npmTest = JSON.stringify({ scripts: { test: 'vitest' } });

  it('prefers scripts/verify.sh, then npm test', async () => {
    const both = await makeWorktree({ 'scripts/verify.sh': '#!/bin/sh\n', 'package.json': npmTest });
    expect(await resolveTestsCommand(makeContext(both))).toEqual({
      runner: 'verify',
      argv: ['bash', 'scripts/verify.sh', '--no-e2e'],
      label: 'verify.sh',
    });
    const npm = await makeWorktree({ 'package.json': npmTest });
    expect(await resolveTestsCommand(makeContext(npm))).toEqual({
      runner: 'npm',
      argv: ['npm', 'test'],
      label: 'npm test',
    });
  });

  it('uses pytest with .factory/tests when present, else bare pytest, else none', async () => {
    const ctx = makeContext(await makeWorktree());
    expect(await resolveTestsCommand({ ...ctx, probe: probeWith(['.factory/tests/']) })).toEqual({
      runner: 'pytest',
      argv: ['python3', '-m', 'pytest', '.factory/tests'],
      label: 'pytest',
    });
    expect((await resolveTestsCommand({ ...ctx, probe: probeWith(['pytest.ini']) })).argv).toEqual([
      'python3',
      '-m',
      'pytest',
    ]);
    expect(await resolveTestsCommand({ ...ctx, probe: probeWith(null) })).toEqual({
      runner: 'none',
      argv: [],
      label: '',
    });
  });
});

describe('lintChecker', () => {
  const tsconfig = '{"compilerOptions":{"strict":true,"noEmit":true},"include":["index.ts"]}';
  it.each<[string, Record<string, string>, Verdict, string | RegExp]>([
    ['npm run lint succeeds', { 'package.json': exitScript('lint', 0) }, 'PASS', 'lint: OK'],
    ['npm run lint fails', { 'package.json': exitScript('lint', 1) }, 'FAIL', 'lint failed'],
    ['tsc passes', { 'tsconfig.json': tsconfig, 'index.ts': 'export const x: number = 1;\n' }, 'PASS', 'tsc: OK'],
    [
      'tsc finds a type error',
      { 'tsconfig.json': tsconfig, 'index.ts': 'export const x: number = "no";\n' },
      'FAIL',
      'tsc failed',
    ],
    [
      'nothing is configured',
      { 'package.json': EMPTY_PKG },
      'SKIP',
      /^no linting configured \(no checks\.lint in .*\) — skipped$/,
    ],
    ['ctx.env is forwarded to npm run lint', { 'package.json': envAssertingPackageJson('lint') }, 'PASS', ''],
  ])('reports when %s', { timeout: 60000 }, async (_label, files, verdict, details) => {
    const worktree = await makeWorktree(files);
    if (files['tsconfig.json']) await linkTypescript(worktree);
    const result = await lintChecker({ ...makeContext(worktree), env: LANE_ENV });
    expect(result.result).toBe(verdict);
    expect(result.details).toMatch(details);
  });
});

describe('linksChecker', () => {
  it.each<[Record<string, string>, Verdict, string]>([
    [{}, 'PASS', 'no HTML files'],
    [{ 'index.html': '<html><body><a href="#">click</a></body></html>' }, 'FAIL', 'placeholder'],
    [{ 'index.html': '<html><body><a href="https://example.com">ok</a></body></html>' }, 'PASS', ''],
  ])('checks %o', async (files, verdict, details) => {
    const result = await linksChecker(makeContext(await makeWorktree(files)));
    expect(result.result).toBe(verdict);
    expect(result.details).toContain(details);
    if (verdict === 'FAIL') expect(result.broken).toBeGreaterThanOrEqual(1);
  });

  async function expectNoPwned(worktree: string) {
    expect(await fileExists(join(worktree, 'pwned'))).toBe(false);
    expect(await fileExists(join(process.cwd(), 'pwned'))).toBe(false);
  }

  it.each([
    ['single quotes', "a'b'c.html"],
    ['double quotes', 'a"b"c.html'],
    ['semicolons', 'a;touch pwned;b.html'],
    ['dollar command substitution', 'a$(touch pwned).html'],
    ['backtick command substitution', 'a`touch pwned`.html'],
    ['combined metacharacters', "a'b $(touch pwned); `touch pwned`.html"],
  ])('reads a filename with %s as data, counting its placeholder link, without executing it', async (_label, name) => {
    const worktree = await makeWorktree({
      [name]: '<html><body><a href="#">click</a><a href="https://example.com">ok</a></body></html>',
    });
    const result = await linksChecker(makeContext(worktree));
    expect(result.result).toBe('FAIL');
    expect(result.broken).toBeGreaterThanOrEqual(1);
    await expectNoPwned(worktree);
  });

  it('handles metacharacters in directory names during traversal', async () => {
    const worktree = await makeWorktree({
      'evil $(touch pwned); dir/index.html': '<a href="https://example.com">ok</a>',
    });
    const result = await linksChecker(makeContext(worktree));
    expect(result).toMatchObject({ result: 'PASS', linksChecked: 1 });
    await expectNoPwned(worktree);
  });

  it('silently skips a subdirectory that cannot be read during traversal', async () => {
    const worktree = await makeWorktree({
      'index.html': '<a href="https://example.com">ok</a>',
      'locked/inner.html': '<a href="#">nope</a>',
    });
    const lockedDir = join(worktree, 'locked');
    await chmod(lockedDir, 0o000);
    try {
      expect(await linksChecker(makeContext(worktree))).toMatchObject({ result: 'PASS', linksChecked: 1 });
    } finally {
      await chmod(lockedDir, 0o755);
    }
  });

  it('deduplicates URLs across files and excludes non-http-ish/fragment links', async () => {
    const worktree = await makeWorktree({
      'a.html':
        '<a href="https://example.com/shared">shared</a><a href="mailto:x@example.com">mail</a><a href="#section">frag</a>',
      'b.html':
        '<a href="https://example.com/shared">shared</a><a href="tel:+15551234567">tel</a><a href="javascript:void(0)">js</a><a href="data:text/plain,x">data</a>',
    });
    expect(await linksChecker(makeContext(worktree))).toMatchObject({ result: 'PASS', linksChecked: 1 });
  });
});

describe('accessibilityChecker', () => {
  const cleanPages = (prefix: string, count: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [`${prefix}${String(i).padStart(2, '0')}.html`, '<main>clean</main>']),
    );

  it('counts images without alt text and placeholder links from HTML files', async () => {
    const worktree = await makeWorktree({
      'a.html': '<img src="a.png">\n<a href="#">x</a>\n<a href="#">y</a>',
      'b.html': '<img src="b.png"><img src="c.png" alt="ok">\n<a href="#">z</a>',
      'c.html': '<img src="d.png">\n<img src="e.png">',
      'd.html': '<img src="f.png" alt="ok">',
      'e.html': '<a href="/ok">ok</a>',
      'nested/g.html': '<img src="g.png">\n<a href="#">nested</a>',
      'nested/j.html': '<section>also clean</section>',
    });
    const result = await accessibilityChecker(makeContext(worktree));
    expect(result.result).toBe('FAIL');
    for (const part of [
      'a.html: 1 images without alt',
      'a.html: 2 placeholder links',
      'b.html: 1 images without alt',
      'b.html: 1 placeholder links',
      'c.html: 2 images without alt',
      'nested/g.html: 1 images without alt',
      'nested/g.html: 1 placeholder links',
      'browser-based axe-core recommended',
    ]) {
      expect(result.details).toContain(part);
    }
  });

  it('passes clean pages and ignores generated-output dirs like coverage reports', async () => {
    const worktree = await makeWorktree({
      'index.html': '<img src="a.png" alt="ok">\n<a href="/ok">ok</a>',
      'nested/page.html': '<main><img src="b.png" alt="also ok"></main>',
      'coverage/core/src/checkers/index.ts.html': '<img src="a.png">\n<a href="#">x</a>\n<a href="#">y</a>',
      'dist/index.html': '<a href="#">z</a>',
    });
    const result = await accessibilityChecker(makeContext(worktree));
    expect(result.result).toBe('PASS');
    expect(result.details).toContain('basic checks passed');
    expect(result.details).not.toContain('not scanned');
  });

  it.each<[string, Record<string, string>, Verdict, string[]]>([
    [
      'more than 20 clean files',
      cleanPages('f', 25),
      'PASS',
      ['first 20 of 25', '5 not scanned', 'basic checks passed'],
    ],
    [
      'an issue beyond the cap',
      { 'z-broken.html': '<img src="x.png">', ...cleanPages('a', 20) },
      'PASS',
      ['first 20 of 21', '1 not scanned'],
    ],
    [
      'an issue in the lexicographically-first files',
      { 'a-bad.html': '<img src="x.png">', ...cleanPages('m', 20) },
      'FAIL',
      ['a-bad.html: 1 images without alt', 'first 20 of 21'],
    ],
  ])('reports truncation for %s', async (_label, files, verdict, parts) => {
    const result = await accessibilityChecker(makeContext(await makeWorktree(files)));
    expect(result.result).toBe(verdict);
    for (const part of parts) expect(result.details).toContain(part);
  });
});

describe('runCustomChecker', () => {
  it('parses a valid verdict and includes checker context in the prompt', async () => {
    const worktree = await makeWorktree();
    const { stub } = makeRouter('{"checker":"custom_x","result":"PASS","details":"all good"}');
    const sandbox = { runtime: 'none' } as SandboxPolicy;
    const { router: recordingRouter, sandboxes } = sandboxRecordingRouter(models, routes, stub);

    const result = await runCustomChecker({ ...makeContext(worktree), sandbox }, 'custom_x', recordingRouter);

    expect(result).toMatchObject({ result: 'PASS', details: 'all good' });
    expect(stub.calls[0].prompt).toContain('custom_x');
    expect(stub.calls[0].prompt).toContain('test constitution');
    expect(sandboxes[0]).toBe(sandbox);
  });

  const NO_JSON = /^checker produced no valid JSON/;
  it.each<[string, string, Verdict, string | RegExp]>([
    [
      'a verdict embedded in prose',
      'Here is my verdict:\n{"checker":"custom_x","result":"FAIL","details":"bad"}\nDone.',
      'FAIL',
      'bad',
    ],
    [
      'details containing braces',
      '{"checker":"custom_x","result":"PASS","details":"config must include {\\"strict\\": true} — found { strict: false }"}',
      'PASS',
      '{"strict": true}',
    ],
    [
      'a verdict after prose containing code braces',
      'I inspected function f() { return { a: 1 }; } and concluded:\n{"checker":"custom_x","result":"FAIL","details":"missing {config} block"}',
      'FAIL',
      /^missing \{config\} block$/,
    ],
    [
      'nested-JSON details',
      '{"checker":"custom_x","result":"PASS","details":"saw {\\"a\\":{\\"b\\":1}}"}',
      'PASS',
      /^saw \{"a":\{"b":1\}\}$/,
    ],
    ['prose with no JSON verdict', 'I could not determine anything.', 'FAIL', NO_JSON],
    ['truncated JSON', '{"checker":"custom_x","result":', 'FAIL', NO_JSON],
    ['unparseable pseudo-JSON', '{"checker": custom_x, "result": PASS}', 'FAIL', NO_JSON],
    ['a missing checker key', '{"result":"PASS","details":"ok"}', 'FAIL', NO_JSON],
  ])('handles %s', async (_label, output, verdict, details) => {
    const result = await runCustomChecker(makeContext(await makeWorktree()), 'custom_x', makeRouter(output).router);
    expect(result.result).toBe(verdict);
    expect(result.details).toMatch(details);
  });

  it.each([
    ['a lowercase result', '{"checker":"custom_x","result":"pass","details":"ok"}', '"result":"pass"'],
    ['an invalid result', '{"checker":"custom_x","result":"PASSED","details":"ok"}', '"result":"PASSED"'],
    [
      'a mismatched checker name',
      '{"checker":"custom_other","result":"PASS","details":"ok"}',
      '"checker":"custom_other"',
    ],
    ['a non-string checker name', '{"checker":42,"result":"PASS","details":"ok"}', '"checker":42'],
    ['a SKIP result', '{"checker":"custom_x","result":"SKIP","details":"ok"}', '"result":"SKIP"'],
    ['non-string details', '{"checker":"custom_x","result":"PASS","details":42}', '"details":42'],
  ])('fails closed on %s', async (_label, output, echoed) => {
    const result = await runCustomChecker(makeContext(await makeWorktree()), 'custom_x', makeRouter(output).router);
    expect(result).toMatchObject({ checker: 'custom_x', result: 'FAIL' });
    expect(result.details).toMatch(/malformed verdict/);
    expect(result.details).toContain(echoed);
  });

  it('fails when the router fails', async () => {
    const stub = new StubModelExecutor({ scripts: { check_custom: [{ fail: 'error' }] } });
    const router = new ModelRouter(models, routes, false, stub);
    const result = await runCustomChecker(makeContext(await makeWorktree()), 'custom_x', router);
    expect(result.result).toBe('FAIL');
    expect(result.details).toMatch(/^checker agent failed: .*error/);
  });

  it('forwards ctx.env and ctx.onPgid to the router', async () => {
    const worktree = await makeWorktree();
    const captured: { env?: unknown; onPgid?: unknown }[] = [];
    const fakeRouter = {
      run: async (_task: string, _prompt: string, options: { env?: unknown; onPgid?: unknown }) => {
        captured.push(options);
        return { model: 'fake-model', output: PASS_VERDICT, attempts: [] };
      },
    } as any;
    const onPgid = () => {};

    await runCustomChecker({ ...makeContext(worktree), env: LANE_ENV, onPgid }, 'custom_x', fakeRouter);
    await runCustomChecker(makeContext(worktree), 'custom_x', fakeRouter);

    expect(captured[0].env).toEqual(LANE_ENV);
    expect(captured[0].onPgid).toBe(onPgid);
    expect(captured[1].env).toBeUndefined();
  });
});

function malformedConstitution(checkers: unknown): Constitution {
  const base: Constitution = { product: 'p', version: 1, checkers: [], body: '', path: 'p.md', source: 'bundled' };
  return Object.assign(base, { checkers });
}

function inlineConstitution(checkers: string[], extra: Partial<Constitution> = {}): Constitution {
  return {
    product: 'myproduct',
    version: 1,
    checkers,
    body: 'Body standard text',
    path: '/c.md',
    source: 'bundled',
    ...extra,
  };
}

async function loadedConstitution(worktree: string, checkers: string[]): Promise<Constitution | null> {
  const dir = await makeWorktree({
    'myproduct.md': `---\nproduct: myproduct\ncheckers:\n${checkers.map((c) => `  - ${c}\n`).join('')}---\nBody standard text\n`,
  });
  return new ConstitutionLoader(dir).resolve(worktree, 'myproduct');
}

describe('isConfigCheckerOutput (#2582) and isUnknownCheckerOutput (#2581)', () => {
  it('matches unknown-checker, schema-error and placeholder FAILs only', () => {
    expect(isConfigCheckerOutput(unknownCheckerOutput('x'))).toBe(true);
    expect(isConfigCheckerOutput(schemaErrorCheckerOutput('checkers', 'is a string, not a list'))).toBe(true);
    expect(isConfigCheckerOutput(unfilledPlaceholderCheckerOutput('<checker-name>'))).toBe(true);
    expect(isConfigCheckerOutput({ checker: 'tests', result: 'FAIL', details: 'zod schema error: bad' })).toBe(false);
    expect(isConfigCheckerOutput({ checker: 'tests', result: 'FAIL', details: 'saw unfilled placeholder here' })).toBe(
      false,
    );
    expect(isConfigCheckerOutput({ ...unfilledPlaceholderCheckerOutput('<a>'), result: 'SKIP' })).toBe(false);
  });

  it('isUnknownCheckerOutput matches unknownCheckerOutput and nothing else', () => {
    expect(isUnknownCheckerOutput(unknownCheckerOutput('x'))).toBe(true);
    expect(isUnknownCheckerOutput({ checker: 'lint', result: 'FAIL', details: 'boom' })).toBe(false);
  });
});

const ALL_BUILT_INS = ['worker_output', 'compile', 'tests', 'lint', 'links', 'accessibility', 'design_smells'];

describe('runAllCheckers', { timeout: 60000 }, () => {
  it('runs worker_output plus declared custom checkers, drops undeclared built-ins and fails closed on unknown checker names', async () => {
    const worktree = await makeWorktree();
    const { router } = makeRouter('{"checker":"custom_style","result":"PASS","details":"ok"}');
    const constitution = await loadedConstitution(worktree, ['custom_style', 'not_a_real_checker']);

    const summary = await runAllCheckers(makeContext(worktree), router, constitution);

    expect(summary.results.map((r) => r.checker)).toEqual(['worker_output', 'custom_style', 'not_a_real_checker']);
    expect(summary.passes + summary.failures + summary.skips).toBe(3);
    const unknown = summary.results.find((result) => result.checker === 'not_a_real_checker');
    expect(unknown?.result).toBe('FAIL');
    expect(unknown?.details).toContain('unknown checker');
  });

  it('turns a non-array or non-string checkers value into a schema-error FAIL (#2582)', async () => {
    const worktree = await makeWorktree();
    const { router } = makeRouter();
    for (const value of ['lint', 5]) {
      const summary = await runAllCheckers(makeContext(worktree), router, malformedConstitution(value));
      const bad = summary.results.filter(isConfigCheckerOutput);
      expect(bad.map((r) => r.checker)).toEqual(['checkers']);
      expect(bad[0]?.details).toContain('config schema error');
      expect(summary.results.every((r) => r.checker.length > 1)).toBe(true);
    }
    const mixed = await runAllCheckers(
      makeContext(worktree),
      router,
      malformedConstitution(['worker_output', 7, { a: 1 }]),
    );
    expect(mixed.results.filter(isConfigCheckerOutput).map((r) => r.checker)).toEqual(['checkers[1]', 'checkers[2]']);
  });

  it('turns a placeholder checkers entry into an unfilled-placeholder FAIL (#2582)', async () => {
    const worktree = await makeWorktree();
    const summary = await runAllCheckers(
      makeContext(worktree),
      makeRouter().router,
      malformedConstitution(['<checker-name>']),
    );
    const fails = summary.results.filter((r) => r.checker === '<checker-name>');
    expect(fails).toHaveLength(1);
    expect(fails[0]?.result).toBe('FAIL');
    expect(fails[0]?.details.startsWith('unfilled placeholder')).toBe(true);
    expect(isUnknownCheckerOutput(fails[0]!)).toBe(false);
    expect(isConfigCheckerOutput(fails[0]!)).toBe(true);
  });

  it('fails closed on an unknown checker alone without routing it to the custom-checker agent, emitting timed events for every checker', async () => {
    const worktree = await makeWorktree();
    const { router, stub } = makeRouter();
    const constitution = await loadedConstitution(worktree, ['not_a_real_checker']);
    const events: LoggedEvent[] = [];

    const summary = await runAllCheckers({ ...makeContext(worktree), log: recordingLog(events) }, router, constitution);

    expect(summary.failures).toBeGreaterThanOrEqual(1);
    expect(summary.results.some((r) => r.checker === 'not_a_real_checker' && r.result === 'FAIL')).toBe(true);
    expect(stub.calls).toHaveLength(0);
    const started = events.filter((e) => e.type === 'checker_started');
    const completed = events.filter((e) => e.type === 'checker_completed');
    expect(started.length).toBe(summary.total);
    expect(completed.length).toBe(summary.total);
    for (const event of completed) expect(event.data?.durationMs).toEqual(expect.any(Number));
    expect(completed.some((e) => typeof e.msg === 'string' && e.msg.includes('not_a_real_checker'))).toBe(true);
  });

  it.each<[string, Constitution, string[]]>([
    [
      "the default-code constitution's declared checkers (#2455)",
      new ConstitutionLoader().load('default-code')!,
      ['worker_output', 'compile', 'tests', 'lint', 'design_smells'],
    ],
    [
      'a declared links checker, dropping undeclared built-ins (#2455)',
      inlineConstitution(['compile', 'links']),
      ['worker_output', 'compile', 'links'],
    ],
    ['every built-in when the constitution declares none', inlineConstitution([]), ALL_BUILT_INS],
  ])('runs %s', async (_label, constitution, names) => {
    const worktree = await makeWorktree();
    const summary = await runAllCheckers(makeContext(worktree), makeRouter().router, constitution);
    expect(summary.results.map((r) => r.checker)).toEqual(names);
  });

  it('runs only built-ins when no constitution is resolved, skipping tests, and listBuiltInCheckers names them', async () => {
    const worktree = await makeWorktree();
    const { router, stub } = makeRouter();

    const summary = await runAllCheckers(makeContext(worktree), router, null);

    expect(summary.results.map((r) => r.checker)).toEqual(ALL_BUILT_INS);
    expect(stub.calls).toHaveLength(0);
    expect(summary.results.find((r) => r.checker === 'tests')?.result).toBe('SKIP');
    expect(summary.skips).toBeGreaterThanOrEqual(1);
    expect(summary.failures + summary.passes + summary.skips).toBe(summary.total);
    expect(listBuiltInCheckers().map((c) => c.name)).toEqual([...ALL_BUILT_INS, 'app_smoke']);
  });

  it('fails the tests checker when constitution.requireTests is true and no test command exists', async () => {
    const worktree = await makeWorktree();
    const constitution = inlineConstitution([], { requireTests: true });
    const summary = await runAllCheckers(makeContext(worktree), makeRouter().router, constitution);
    expect(summary.results.find((r) => r.checker === 'tests')?.result).toBe('FAIL');
  });

  it('restricts the run to the `only` names (#1925)', async () => {
    const ctx = makeContext(await makeWorktree());
    const { router } = makeRouter();
    expect((await runAllCheckers(ctx, router, null, undefined, ['lint'])).results.map((r) => r.checker)).toEqual([
      'lint',
    ]);
    expect((await runAllCheckers(ctx, router, null, undefined, [])).total).toBe(0);
  });

  it('does not throw and fails closed when package.json is unreadable', async () => {
    const worktree = await makeWorktree();
    await mkdir(join(worktree, 'package.json'));
    const summary = await runAllCheckers(makeContext(worktree), makeRouter().router, null);
    for (const name of ['compile', 'tests', 'lint']) {
      expect(summary.results.find((r) => r.checker === name)?.result).toBe('FAIL');
    }
  });

  it('calls onActivity twice per checker (#1326)', async () => {
    let touches = 0;
    const ctx = { ...makeContext(await makeWorktree()), onActivity: async () => void touches++ };
    const summary = await runAllCheckers(ctx, makeRouter().router, null);
    expect(summary.total).toBeGreaterThan(0);
    expect(touches).toBe(summary.total * 2);
  });

  it('logs activity_touch_failed and swallows a rejecting onActivity without failing checkers', async () => {
    const events: LoggedEvent[] = [];
    const ctx = {
      ...makeContext(await makeWorktree()),
      log: recordingLog(events),
      onActivity: async () => Promise.reject(new Error('disk full')),
    };
    const summary = await runAllCheckers(ctx, makeRouter().router, null);
    const failures = events.filter((e) => e.type === 'activity_touch_failed');
    expect(failures.length).toBe(summary.total * 2);
    expect(failures[0].msg).toContain('disk full');
  });

  it('probes the worktree exactly once per round and checkers read probe.htmlFiles instead of walking the disk', async () => {
    const worktree = await makeWorktree({
      'a.html': '<a href="https://example.com">ok</a>',
      'b.html': '<a href="https://example.com/b">ok</a>',
      'c.html': '<a href="https://example.com/c">ok</a>',
    });
    const probe: WorktreeProbe = {
      packageJson: { status: 'loaded', value: { scripts: {} } },
      htmlFiles: ['a.html'],
      playwrightConfigFiles: [],
      playwrightConfigContents: {},
      scripts: {},
      pythonTestSurface: { present: false, sources: [] },
      lintConfig: null,
    };
    let probes = 0;
    const ctx = {
      ...makeContext(worktree),
      probeWorktree: async () => {
        probes++;
        return probe;
      },
    };

    const summary = await runAllCheckers(ctx, makeRouter().router, null);

    expect(probes).toBe(1);
    expect(summary.results.find((r) => r.checker === 'links')).toMatchObject({ result: 'PASS', linksChecked: 1 });
    expect(summary.results.find((r) => r.checker === 'accessibility')?.result).toBe('PASS');
  });
});

describe('listBuiltInCheckers', () => {
  it('gives every checker a non-empty single-line description', () => {
    for (const c of listBuiltInCheckers()) expect(c.description).toMatch(/^[^\n]+$/);
  });
});

describe('regression_hunt output (#1839)', () => {
  const finding = {
    input: 'npm-shrinkwrap.json only',
    before: 'npm ci installs',
    after: 'npm install ignores lock',
    evidence: 'ran it',
    reproduced: true,
  };

  it('counts a SKIP under skips, never passes, and keeps findings on a FAIL', () => {
    const summary = summarizeCheckerOutputs([
      { checker: 'regression_hunt', result: 'SKIP', details: 'review floor class A — regression hunt not run' },
      { checker: 'regression_hunt', result: 'FAIL', details: 'regressed', findings: [finding] },
    ]);
    expect(summary.skips).toBe(1);
    expect(summary.passes).toBe(0);
    expect(summary.results[1]?.findings).toEqual([finding]);
  });

  it('renders no findings for an empty list, and a reproduced finding truncating only evidence', () => {
    expect(renderCheckerFindings([])).toEqual(['- no findings']);
    const longAfter = 'a'.repeat(400);
    const [line] = renderCheckerFindings([
      { ...finding, input: 'line1\nline2', after: longAfter, evidence: 'e'.repeat(400) },
    ]);
    expect(line).toContain('input: line1 line2');
    expect(line).toContain(`after: ${longAfter}`);
    expect(line).toContain('reproduced');
    expect(line).toContain(`${'e'.repeat(300)}…`);
    expect(line).not.toContain('\n');
  });
});

describe('requireRunnableChecker (#2493)', () => {
  const constitution = (optional: string[] = []) =>
    inlineConstitution(['design_smells'], { optionalCheckers: optional });
  const unavailable = {
    checker: 'design_smells',
    result: 'SKIP' as const,
    unavailable: true,
    details: "design critic unavailable: All models failed for task 'check_design'",
  };

  it('fails a required check that no model could run, and warns about the environment', () => {
    const logs: Array<[string, string]> = [];
    const out = requireRunnableChecker(unavailable, constitution(), (type, msg) => logs.push([type, msg]));
    expect(out.result).toBe('FAIL');
    expect(out.details).toContain('required check could not run');
    expect(logs).toEqual([
      ['environment_warning', expect.stringContaining('required check design_smells could not run')],
    ]);
  });

  it('lets optional checks, checks outside the constitution, ordinary skips and passes alone', () => {
    expect(requireRunnableChecker(unavailable, constitution(['design_smells'])).result).toBe('SKIP');
    expect(requireRunnableChecker(unavailable, null).result).toBe('SKIP');
    expect(requireRunnableChecker({ ...unavailable, unavailable: undefined }, constitution()).result).toBe('SKIP');
    expect(
      requireRunnableChecker({ checker: 'design_smells', result: 'PASS', details: '' }, constitution()).result,
    ).toBe('PASS');
  });
});
