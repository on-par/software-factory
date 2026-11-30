import { execFile as execFileCb } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { ModelsConfig, RoutesConfig } from '../config/index.js';
import { ModelRouter } from '../router/index.js';
import type { SandboxPolicy } from '../sandbox/index.js';
import { StubModelExecutor } from '../router/stub.js';
import { createTempWorktrees } from '../test-support/temp-worktree.js';
import { sandboxRecordingRouter } from '../test-support/recorders.js';
import {
  BASE_REF_CANDIDATES,
  buildDesignSmellPrompt,
  captureDiffBase,
  collectDesignDiff,
  DESIGN_SMELLS_CHECKER,
  type CollectedDiff,
  type DesignSmell,
  designSmellsChecker,
  designSmellsEnabled,
  type DiffRunner,
  MAX_DIFF_CHARS,
  MAX_SMELLS_RENDERED,
  parseDesignSmellVerdict,
  renderRejectedSmells,
  renderSmellDetails,
  SMELL_KINDS,
  WORKER_OUTPUT_CHECKER,
  workerOutputChecker,
} from './design-smells.js';
import type { CheckerContext } from './index.js';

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

const routes: RoutesConfig = { version: 1, routes: { check_design: { tier: 'boss', description: 'stub' } } };

const CLEAN_VERDICT = '{"checker":"design_smells","result":"PASS","smells":[]}';

function makeRouter(output = CLEAN_VERDICT): { router: ModelRouter; stub: StubModelExecutor } {
  const stub = new StubModelExecutor({ scripts: { check_design: [{ output }] } });
  return { router: new ModelRouter(models, routes, false, stub), stub };
}

const { makeWorktree, cleanup } = createTempWorktrees('design-smells-test-');

afterEach(async () => {
  await cleanup();
});

const execFile = promisify(execFileCb);

async function commit(worktree: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(worktree, path)), { recursive: true });
    await writeFile(join(worktree, path), contents);
  }
  await execFile('git', ['add', '-A'], { cwd: worktree });
  await execFile('git', ['commit', '-m', message], { cwd: worktree });
  return (await execFile('git', ['rev-parse', 'HEAD'], { cwd: worktree })).stdout.trim();
}

async function makeRemoteLessGitRepo(): Promise<{ worktree: string; baseSha: string }> {
  const worktree = await makeWorktree();
  await execFile('git', ['init', '--initial-branch=main'], { cwd: worktree });
  await execFile('git', ['config', 'user.email', 'tests@example.com'], { cwd: worktree });
  await execFile('git', ['config', 'user.name', 'Tests'], { cwd: worktree });
  return { worktree, baseSha: await commit(worktree, { 'README.md': '# fixture\n' }, 'initial') };
}

function makeContext(worktree: string, overrides: Partial<CheckerContext> = {}): CheckerContext {
  return { worktree, specPath: join(worktree, 'no-such-spec.md'), constitutionBody: 'test constitution', ...overrides };
}

function smell(overrides: Partial<DesignSmell> = {}): DesignSmell {
  return {
    kind: 'cast-to-pass',
    file: 'packages/core/src/a.ts',
    line: 42,
    evidence: 'casts result as any to satisfy the return type',
    suggestion: 'change the return type to include undefined',
    ...overrides,
  };
}

const BAD_SMELL = { kind: 'cast_to_pass', file: 'b.ts', evidence: 'e', suggestion: 's' };

function recordingRun(respond: (argv: readonly string[]) => { ok: boolean; stdout: string } | undefined) {
  const calls: { argv: readonly string[]; cwd: string }[] = [];
  const run: DiffRunner = async (argv, cwd) => {
    calls.push({ argv, cwd });
    return respond(argv) ?? { ok: true, stdout: '' };
  };
  return { run, calls };
}

const revParseOk = (argv: readonly string[]) => (argv[1] === 'rev-parse' ? { ok: true, stdout: '' } : undefined);
const failAll: DiffRunner = async () => ({ ok: false, stdout: '' });

describe('collectDesignDiff', () => {
  it('resolves origin/main and issues the three-dot diff with DIFF_EXCLUDES pathspecs so generated/vendored/cache paths never count as implementation', async () => {
    const { run, calls } = recordingRun((argv) =>
      argv.includes('origin/main...HEAD') ? { ok: true, stdout: 'diff --git a/x.ts b/x.ts\n+added line\n' } : undefined,
    );

    const result = await collectDesignDiff('/worktree', run, { fallbackBaseRef: 'presha123' });

    expect(result.baseRef).toBe('origin/main');
    expect(result.text).toContain('added line');
    expect(calls[0]?.argv[4]).toBe('origin/main^{commit}');
    const committedCall = calls.find((c) => c.argv.includes('origin/main...HEAD'));
    expect(committedCall?.cwd).toBe('/worktree');
    expect(committedCall?.argv).toEqual(
      expect.arrayContaining([
        'git',
        'diff',
        '--unified=3',
        'origin/main...HEAD',
        '--',
        '.',
        ':!package-lock.json',
        ':!**/package-lock.json',
        ':!*.lock',
        ':!dist/**',
        ':!**/dist/**',
        ':!coverage/**',
        ':!**/*.snap',
        ':!**/__pycache__/**',
        ':!**/*.pyc',
      ]),
    );
  });

  it('uses the provided fallbackBaseRef (the pre-build HEAD) when a caller-provided checkout has no remote base', async () => {
    const { run, calls } = recordingRun((argv) => {
      if (argv[1] === 'rev-parse') return { ok: argv[4] === 'presha123^{commit}', stdout: '' };
      if (argv.includes('presha123...HEAD')) return { ok: true, stdout: 'diff --git a/x.ts b/x.ts\n+added line\n' };
      return undefined;
    });

    const result = await collectDesignDiff('/worktree', run, { fallbackBaseRef: 'presha123' });

    expect(result.skipReason).toBeUndefined();
    expect(result.baseRef).toBe('presha123');
    expect(result.text).toContain('added line');
    expect(calls.some((c) => c.argv.includes('presha123...HEAD'))).toBe(true);
  });

  it.each<[string, { fallbackBaseRef?: string }, string[]]>([
    ['neither base ref resolves', {}, ['origin/main', 'origin/master']],
    ['the fallbackBaseRef also fails to verify', { fallbackBaseRef: 'deadbeef' }, ['no fallback base']],
  ])('returns skipReason when %s', async (_label, opts, parts) => {
    const result = await collectDesignDiff('/worktree', failAll, opts);
    expect(result).toMatchObject({ baseRef: null, text: '' });
    for (const part of parts) expect(result.skipReason).toContain(part);
    expect(BASE_REF_CANDIDATES).toEqual(['origin/main', 'origin/master']);
  });

  it('reports excludedPaths when the filtered diff is empty but raw changes exist, so callers can tell generated/cache-only churn from no change', async () => {
    const { run } = recordingRun((argv) => {
      if (argv.includes('--name-only') && argv.includes('origin/main...HEAD')) {
        return { ok: true, stdout: 'pkg/__pycache__/mod.cpython-311.pyc\na/first.pyc\n' };
      }
      if (argv.includes('--name-only') && argv.includes('HEAD'))
        return { ok: true, stdout: 'a/first.pyc\nz/last.pyc\n' };
      return revParseOk(argv);
    });

    const result = await collectDesignDiff('/worktree', run);

    expect(result.text).toBe('');
    expect(result.skipReason).toBeUndefined();
    expect(result.excludedPaths).toEqual(['a/first.pyc', 'pkg/__pycache__/mod.cpython-311.pyc', 'z/last.pyc']);
  });

  it('returns empty text, untruncated, with no excludedPaths when every diff is empty', async () => {
    const result = await collectDesignDiff('/worktree', recordingRun(revParseOk).run);
    expect(result).toMatchObject({ text: '', truncated: false });
    expect(result.excludedPaths).toBeUndefined();
  });

  it('does not run the name-only diffs when the filtered diff is non-empty', async () => {
    const { run, calls } = recordingRun((argv) =>
      argv.includes('origin/main...HEAD') ? { ok: true, stdout: 'real diff\n' } : revParseOk(argv),
    );
    const result = await collectDesignDiff('/worktree', run);
    expect(result.text).toContain('real diff');
    expect(result.excludedPaths).toBeUndefined();
    expect(calls.some((c) => c.argv.includes('--name-only'))).toBe(false);
  });

  it('falls back to origin/master when the first rev-parse fails', async () => {
    const { run } = recordingRun((argv) =>
      argv[4] === 'origin/main^{commit}' ? { ok: false, stdout: '' } : undefined,
    );
    expect((await collectDesignDiff('/worktree', run)).baseRef).toBe('origin/master');
  });

  it('appends uncommitted changes under a header when git diff HEAD is non-empty', async () => {
    const { run } = recordingRun((argv) => {
      if (argv.includes('origin/main...HEAD')) return { ok: true, stdout: 'committed diff\n' };
      if (argv.includes('HEAD') && argv[1] === 'diff') return { ok: true, stdout: 'uncommitted diff\n' };
      return revParseOk(argv);
    });
    const { text } = await collectDesignDiff('/worktree', run);
    for (const part of ['committed diff', '### Uncommitted changes in the worktree', 'uncommitted diff']) {
      expect(text).toContain(part);
    }
  });

  it('sets truncated and appends the marker past MAX_DIFF_CHARS', async () => {
    const { run } = recordingRun((argv) =>
      argv.includes('origin/main...HEAD') ? { ok: true, stdout: 'x'.repeat(MAX_DIFF_CHARS + 500) } : revParseOk(argv),
    );
    const result = await collectDesignDiff('/worktree', run);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain(`[diff truncated at ${MAX_DIFF_CHARS} characters]`);
  });

  it('origin/main outranks the captured base', { timeout: 120_000 }, async () => {
    const { worktree, baseSha } = await makeRemoteLessGitRepo();
    await execFile('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: worktree });
    const otherSha = await commit(worktree, { 'second.ts': 'export const second = true;\n' }, 'second');

    const result = await collectDesignDiff(worktree, undefined, { fallbackBaseRef: otherSha });

    expect(result.baseRef).toBe('origin/main');
    expect(result.skipReason).toBeUndefined();
  });

  it(
    'baseRefOverride outranks origin/main and diffs only commits after the override',
    { timeout: 120_000 },
    async () => {
      const { worktree, baseSha } = await makeRemoteLessGitRepo();
      await execFile('git', ['update-ref', 'refs/remotes/origin/main', baseSha], { cwd: worktree });
      await commit(worktree, { 'parent.ts': 'export const parent = true;\n' }, 'parent');
      await execFile('git', ['branch', 'slice-1'], { cwd: worktree });
      await commit(worktree, { 'child.ts': 'export const child = true;\n' }, 'child');

      const result = await collectDesignDiff(worktree, undefined, { baseRefOverride: 'slice-1' });

      expect(result.baseRef).toBe('slice-1');
      expect(result.skipReason).toBeUndefined();
      expect(result.text).toContain('child.ts');
      expect(result.text).not.toContain('parent.ts');
    },
  );

  it('returns a skipReason naming an unresolvable baseRefOverride without falling back to origin/main', async () => {
    const { run, calls } = recordingRun((argv) =>
      argv[1] === 'rev-parse' ? { ok: argv[4] === 'origin/main^{commit}', stdout: '' } : undefined,
    );

    const result = await collectDesignDiff('/worktree', run, {
      baseRefOverride: 'missing-ref',
      fallbackBaseRef: 'presha123',
    });

    expect(result).toMatchObject({ baseRef: null, text: '' });
    expect(result.skipReason).toContain('missing-ref');
    const flat = calls.map((c) => c.argv.join(' '));
    for (const forbidden of ['origin/main^{commit}', 'presha123^{commit}', 'git diff']) {
      expect(flat.some((c) => c.includes(forbidden))).toBe(false);
    }
  });
});

describe('captureDiffBase', () => {
  it('returns the trimmed HEAD SHA on success', async () => {
    const { run, calls } = recordingRun(() => ({ ok: true, stdout: 'abc123def\n' }));
    await expect(captureDiffBase('/worktree', run)).resolves.toBe('abc123def');
    expect(calls[0]?.argv).toEqual(['git', 'rev-parse', 'HEAD']);
  });

  it.each([
    ['git rev-parse HEAD fails', { ok: false, stdout: '' }],
    ['the output is empty despite an ok exit', { ok: true, stdout: '\n' }],
  ])('returns undefined when %s', async (_label, response) => {
    await expect(captureDiffBase('/worktree', async () => response)).resolves.toBeUndefined();
  });
});

describe('designSmellsEnabled', () => {
  it.each([
    [{}, true],
    [{ FACTORY_DESIGN_SMELLS: '0' }, false],
    [{ FACTORY_DESIGN_SMELLS: '1' }, true],
  ])('%o -> %s', (env, expected) => {
    expect(designSmellsEnabled(env)).toBe(expected);
  });
});

describe('workerOutputChecker', () => {
  it('passes ctx.parentBaseRef as baseRefOverride (#2716)', async () => {
    const seen: (string | undefined)[] = [];
    const collectDiff = async (_w: string, _n: unknown, opts?: { baseRefOverride?: string }) => {
      seen.push(opts?.baseRefOverride);
      return { text: '', baseRef: 'origin/main', truncated: false };
    };
    await workerOutputChecker(makeContext('/worktree', { parentBaseRef: 'slice-1' }), { collectDiff });
    await workerOutputChecker(makeContext('/worktree'), { collectDiff });
    expect(seen).toEqual(['slice-1', undefined]);
  });

  it.each<[string, CollectedDiff, 'PASS' | 'FAIL' | 'SKIP', string]>([
    [
      'an empty diff',
      { text: '', baseRef: 'origin/main', truncated: false },
      'FAIL',
      'worker produced no diff against origin/main; no implementation was produced',
    ],
    [
      'a diff with product changes',
      { text: 'diff --git a/a.ts b/a.ts\n+export const changed = true;\n', baseRef: 'origin/main', truncated: false },
      'PASS',
      '',
    ],
    [
      'no collectable remote baseline',
      { text: '', baseRef: null, truncated: false, skipReason: 'no base ref (tried origin/main, origin/master)' },
      'SKIP',
      '',
    ],
  ])('judges %s', async (_label, diff, verdict, details) => {
    const result = await workerOutputChecker(makeContext('/worktree'), { collectDiff: async () => diff });
    expect(result).toMatchObject({ checker: WORKER_OUTPUT_CHECKER, result: verdict });
    expect(result.details).toContain(details);
  });

  it('passes against the run-start base when the worker committed', { timeout: 120_000 }, async () => {
    const { worktree, baseSha } = await makeRemoteLessGitRepo();
    await commit(worktree, { 'src/impl.ts': 'export const implemented = true;\n' }, 'implement');

    const result = await workerOutputChecker(makeContext(worktree, { diffBase: baseSha }));

    expect(result).toMatchObject({ checker: WORKER_OUTPUT_CHECKER, result: 'PASS' });
    expect(result.details).toContain(baseSha);
  });

  it('fails (not skips) when nothing changed since run start', { timeout: 120_000 }, async () => {
    const { worktree, baseSha } = await makeRemoteLessGitRepo();
    const result = await workerOutputChecker(makeContext(worktree, { diffBase: baseSha }));
    expect(result).toMatchObject({ checker: WORKER_OUTPUT_CHECKER, result: 'FAIL' });
    expect(result.details).toContain(baseSha);
    expect(result.details).toContain('no implementation was produced');
  });
});

describe.each([
  ['workerOutputChecker', (ctx: CheckerContext, _router: ModelRouter) => workerOutputChecker(ctx)],
  ['designSmellsChecker', (ctx: CheckerContext, router: ModelRouter) => designSmellsChecker(ctx, router)],
])('%s in a repo with no base of any kind', (_name, check) => {
  it('skips with a reason naming the missing base', { timeout: 120_000 }, async () => {
    const { worktree } = await makeRemoteLessGitRepo();
    const { router, stub } = makeRouter();

    const withoutFallback = await check(makeContext(worktree), router);
    expect(withoutFallback.result).toBe('SKIP');
    expect(withoutFallback.details).toContain('no base ref (tried origin/main, origin/master)');

    const unverifiableFallback = await check(makeContext(worktree, { diffBase: 'deadbeef' }), router);
    expect(unverifiableFallback.result).toBe('SKIP');
    expect(unverifiableFallback.details).toContain('no fallback base');
    expect(stub.calls).toHaveLength(0);
  });
});

describe('buildDesignSmellPrompt', () => {
  const base = {
    worktree: '/worktree',
    diff: 'diff --git a/x.ts b/x.ts\n+const x = 1 as any;\n',
    truncated: false,
    baseRef: 'origin/main',
    specText: 'the frozen spec text',
    constitutionBody: 'the constitution body',
    adrCtx: '## Active architecture decisions (docs/adr)\n\nADR-0004 binding',
    designGrounding: '## Design grounding (from the frozen PLAN artifact)\n\ntarget types',
  };

  it('contains the diff, base ref, constitution body, ADR block, design grounding and every smell kind', () => {
    const prompt = buildDesignSmellPrompt(base);
    for (const part of [
      base.diff,
      'DIFF BASE: origin/main',
      'the constitution body',
      'ADR-0004 binding',
      'target types',
      ...SMELL_KINDS,
    ]) {
      expect(prompt).toContain(part);
    }
    expect(prompt).not.toContain('diff truncated');
  });

  it('omits empty ADR and design-grounding sections and states a truncation', () => {
    const prompt = buildDesignSmellPrompt({ ...base, adrCtx: '', designGrounding: '', truncated: true });
    expect(prompt).not.toContain('Active architecture decisions');
    expect(prompt).not.toContain('Design grounding');
    expect(prompt).toContain('diff truncated');
  });
});

describe('parseDesignSmellVerdict', () => {
  it.each([
    ['a valid verdict', CLEAN_VERDICT, 'PASS'],
    [
      'a verdict embedded in prose',
      'Here is my verdict:\n{"checker":"design_smells","result":"FAIL","smells":[]}\nDone.',
      'FAIL',
    ],
    ['an omitted smells field', '{"checker":"design_smells","result":"PASS"}', 'PASS'],
    ['a null smells field', '{"checker":"design_smells","result":"PASS","smells":null}', 'PASS'],
  ])('parses %s with no smells and nothing rejected', (_label, output, result) => {
    const { verdict, rejected, reason } = parseDesignSmellVerdict(output);
    expect(reason).toBeUndefined();
    expect(rejected).toEqual([]);
    expect(verdict).toMatchObject({ result, smells: [] });
  });

  it('parses a verdict whose evidence contains braces', () => {
    const { verdict } = parseDesignSmellVerdict(
      '{"checker":"design_smells","result":"FAIL","smells":[{"kind":"cast-to-pass","file":"a.ts","evidence":"casts as { foo: 1 }","suggestion":"fix the type"}]}',
    );
    expect(verdict?.smells[0]?.evidence).toContain('{ foo: 1 }');
  });

  it.each([
    ['a wrong checker value', '{"checker":"not_design_smells","result":"PASS","smells":[]}', 'malformed verdict'],
    ['no JSON', 'I could not determine anything.', 'no valid JSON'],
    ['a non-array smells field', '{"checker":"design_smells","result":"PASS","smells":"lots"}', 'malformed verdict'],
  ])('returns null with a reason on %s', (_label, output, reason) => {
    const parsed = parseDesignSmellVerdict(output);
    expect(parsed.verdict).toBeNull();
    expect(parsed.rejected).toEqual([]);
    expect(parsed.reason).toContain(reason);
  });

  it('salvages valid elements and reports invalid ones when the array is mixed, so one malformed smell cannot discard its valid siblings', () => {
    const output = JSON.stringify({
      checker: 'design_smells',
      result: 'FAIL',
      smells: [smell({ file: 'a.ts' }), BAD_SMELL, smell({ file: 'c.ts', suggestion: '' })],
    });

    const { verdict, rejected } = parseDesignSmellVerdict(output);

    expect(verdict?.result).toBe('FAIL');
    expect(verdict?.smells.map((s) => s.file)).toEqual(['a.ts']);
    expect(rejected.map((r) => r.index)).toEqual([1, 2]);
    expect(rejected[0]!.errors.join(' ')).toContain('kind');
    expect(rejected[1]!.errors.join(' ')).toContain('suggestion');
  });

  it('salvages nothing but still returns a verdict when every element is invalid', () => {
    const output = JSON.stringify({
      checker: 'design_smells',
      result: 'FAIL',
      smells: [BAD_SMELL, { ...BAD_SMELL, kind: 'cast-to-pass', file: '' }],
    });
    const { verdict, rejected } = parseDesignSmellVerdict(output);
    expect(verdict?.smells).toEqual([]);
    expect(rejected).toHaveLength(2);
  });

  it('rejects a non-object smells element without a stray leading colon', () => {
    const { rejected } = parseDesignSmellVerdict('{"checker":"design_smells","result":"FAIL","smells":[42]}');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.errors[0]).toMatch(/^[^:].*expected object/);
  });
});

describe('renderSmellDetails and renderRejectedSmells', () => {
  it('renders [kind] file:line — evidence → suggested: ...', () => {
    const rendered = renderSmellDetails([smell()]);
    expect(rendered).toContain('[cast-to-pass] packages/core/src/a.ts:42');
    expect(rendered).toContain('casts result as any to satisfy the return type');
    expect(rendered).toContain('suggested: change the return type to include undefined');
  });

  it('omits :line when absent', () => {
    const rendered = renderSmellDetails([smell({ line: undefined })]);
    expect(rendered).toContain('packages/core/src/a.ts —');
    expect(rendered).not.toMatch(/a\.ts:\d/);
  });

  it('truncates long fields', () => {
    const rendered = renderSmellDetails([smell({ evidence: 'x'.repeat(500), suggestion: 'y'.repeat(500) })]);
    expect(rendered).toContain('…');
    expect(rendered.length).toBeLessThan(1200);
  });

  it('renders the dropped count, index and zod message so a malformed finding is visible, not silent', () => {
    const rendered = renderRejectedSmells([{ index: 2, errors: ['kind: Invalid enum value'] }]);
    expect(rendered).toContain('1 malformed smell element(s) dropped');
    expect(rendered).toContain('[2] kind: Invalid enum value');
  });

  it('caps both at MAX_SMELLS_RENDERED and reports (N more)', () => {
    const count = MAX_SMELLS_RENDERED + 3;
    const smells = renderSmellDetails(Array.from({ length: count }, (_, i) => smell({ file: `f${i}.ts` })));
    expect(smells).toContain(`${count} program-design smell(s)`);
    expect(smells).toContain('(3 more)');
    const rejected = renderRejectedSmells(
      Array.from({ length: count }, (_, index) => ({ index, errors: ['kind: x'] })),
    );
    expect(rejected).toContain(`${count} malformed smell element(s) dropped`);
    expect(rejected).toContain('(3 more)');
  });
});

describe('designSmellsChecker', () => {
  const cleanDiff = { text: 'diff --git a/x.ts b/x.ts\n+const x = 1;\n', baseRef: 'origin/main', truncated: false };
  const verdict = (result: string, smells: unknown[]) => JSON.stringify({ checker: 'design_smells', result, smells });

  it('fails the gate when a cast-to-pass smell is reported (rework-loop trigger)', async () => {
    const worktree = await makeWorktree();
    const sandbox = { runtime: 'none' } as SandboxPolicy;
    const { stub } = makeRouter(verdict('FAIL', [smell({ suggestion: 'widen the parameter type instead' })]));
    const { router: recordingRouter, sandboxes } = sandboxRecordingRouter(models, routes, stub);

    const result = await designSmellsChecker(
      makeContext(worktree, { sandbox, constitutionBody: 'unique constitution marker' }),
      recordingRouter,
      undefined,
      { collectDiff: async () => cleanDiff },
    );

    expect(result).toMatchObject({ checker: DESIGN_SMELLS_CHECKER, result: 'FAIL' });
    expect(result.details).toContain('packages/core/src/a.ts:42');
    expect(result.details).toContain('widen the parameter type instead');
    expect(result.details).not.toContain('malformed');
    expect(stub.calls[0].prompt).toContain('unique constitution marker');
    expect(stub.calls[0].prompt).toContain(cleanDiff.text);
    expect(sandboxes[0]).toBe(sandbox);
  });

  it.each<
    [string, string, Partial<CollectedDiff>, Record<string, string> | undefined, 'PASS' | 'FAIL' | 'SKIP', string[]]
  >([
    ['a clean verdict', CLEAN_VERDICT, {}, undefined, 'PASS', ['no program-design smells found']],
    ['FACTORY_DESIGN_SMELLS=0', CLEAN_VERDICT, {}, { FACTORY_DESIGN_SMELLS: '0' }, 'SKIP', ['FACTORY_DESIGN_SMELLS=0']],
    [
      'a collector skipReason',
      CLEAN_VERDICT,
      { text: '', baseRef: null, skipReason: 'no base ref' },
      undefined,
      'SKIP',
      ['no base ref'],
    ],
    ['an empty diff', CLEAN_VERDICT, { text: '' }, undefined, 'SKIP', ['nothing to critique']],
    ['unparsable critic output', 'I could not determine anything.', {}, undefined, 'FAIL', ['no valid JSON']],
    [
      'a malformed envelope',
      '{"checker":"not_design_smells","result":"PASS","smells":[]}',
      {},
      undefined,
      'FAIL',
      ['malformed verdict'],
    ],
    [
      'a mixed valid/invalid smells array',
      verdict('FAIL', [smell({ suggestion: 'widen the parameter type instead' }), BAD_SMELL]),
      {},
      undefined,
      'FAIL',
      ['packages/core/src/a.ts', 'widen the parameter type instead', 'malformed smell element(s) dropped'],
    ],
    ['only invalid smells', verdict('FAIL', [BAD_SMELL]), {}, undefined, 'FAIL', ['no usable findings']],
    ['a rejected element with a PASS verdict', verdict('PASS', [BAD_SMELL]), {}, undefined, 'FAIL', []],
    ['FAIL with no smells', verdict('FAIL', []), {}, undefined, 'PASS', ['not actionable']],
    [
      'findings on a truncated diff',
      verdict('FAIL', [smell({ kind: 'swallowed-error' })]),
      { truncated: true },
      undefined,
      'FAIL',
      ['diff was truncated'],
    ],
  ])('judges %s', async (_label, output, diff, env, result, parts) => {
    const out = await designSmellsChecker(makeContext(await makeWorktree()), makeRouter(output).router, undefined, {
      collectDiff: async () => ({ ...cleanDiff, ...diff }),
      ...(env ? { env } : {}),
    });
    expect(out.result).toBe(result);
    for (const part of parts) expect(out.details).toContain(part);
  });

  it('skips naming the error when the router throws, marking it unavailable when no model can run (#2493)', async () => {
    const stub = new StubModelExecutor({ scripts: { check_design: [{ fail: 'error' }] } });
    const failing = await designSmellsChecker(
      makeContext(await makeWorktree()),
      new ModelRouter(models, routes, false, stub),
      undefined,
      { collectDiff: async () => cleanDiff },
    );
    expect(failing.result).toBe('SKIP');
    expect(failing.details).toMatch(/design critic unavailable.*error/);

    const router = {
      run: async () => {
        throw new Error("All models failed for task 'check_design': gpt-5.6-luna-high(cli_missing)");
      },
    } as any;
    const unavailable = await designSmellsChecker(makeContext(await makeWorktree()), router, undefined, {
      collectDiff: async () => cleanDiff,
      env: {},
    });
    expect(unavailable).toMatchObject({ result: 'SKIP', unavailable: true });
  });

  it(
    'prompts with DIFF BASE = captured SHA and hides nested cache churn (DIFF_EXCLUDES ":!**/" pathspecs need a directory component)',
    { timeout: 120_000 },
    async () => {
      const { worktree, baseSha } = await makeRemoteLessGitRepo();
      await commit(
        worktree,
        {
          'app.py': 'def handler():\n    return "changed"\n',
          'pkg/__pycache__/app.cpython-311.pyc': 'bytecode',
          'pkg/mod.pyc': 'bytecode',
          'pkg/.pytest_cache/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55',
        },
        'python change plus cache churn',
      );
      const { router, stub } = makeRouter();

      const result = await designSmellsChecker(makeContext(worktree, { diffBase: baseSha }), router);

      expect(result.result).toBe('PASS');
      expect(stub.calls).toHaveLength(1);
      const prompt = stub.calls[0].prompt;
      for (const part of [`DIFF BASE: ${baseSha}`, 'app.py', 'return "changed"']) expect(prompt).toContain(part);
      for (const part of ['__pycache__', '.pyc', '.pytest_cache']) expect(prompt).not.toContain(part);
    },
  );
});
