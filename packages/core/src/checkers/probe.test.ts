import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempWorktrees } from '../test-support/temp-worktree.js';
import {
  countPlaceholderLinks,
  detectLintConfig,
  detectPythonTestSurface,
  fileExists,
  findHtmlFiles,
  type LintConfigProbe,
  type PackageJsonProbe,
  partitionHtmlFiles,
  probeWorktree,
  type PythonTestSurface,
  type PythonTestSurfaceSource,
  type WorktreeProbe,
} from './probe.js';

const { makeWorktree, cleanup } = createTempWorktrees('checker-probe-test-');

afterEach(async () => {
  await cleanup();
});

describe('probeWorktree', () => {
  it('captures package.json scripts, an ordered HTML walk, and Playwright config facts', async () => {
    const worktree = await makeWorktree({
      'package.json': JSON.stringify({
        scripts: { build: 'tsc', e2e: 'playwright test', lint: 42 },
        version: '1.0.0',
      }),
      'a.html': '<a href="https://example.com">ok</a>',
      'nested/b.html': '<a href="#">x</a>',
      'playwright.config.ts': 'export default { use: { headless: false } };\n',
      'coverage/skipped.html': '<a href="#">y</a>',
      'dist/index.html': '<a href="#">z</a>',
    });

    const probe: WorktreeProbe = await probeWorktree(worktree);
    const pkg: PackageJsonProbe = probe.packageJson;

    expect(pkg).toEqual({ status: 'loaded', value: expect.any(Object) });
    expect(probe.htmlFiles).toEqual(['a.html', 'nested/b.html']);
    expect(probe.playwrightConfigFiles).toEqual(['playwright.config.ts']);
    expect(probe.playwrightConfigContents).toEqual({
      'playwright.config.ts': 'export default { use: { headless: false } };\n',
    });
    expect(probe.scripts).toEqual({ build: 'tsc', e2e: 'playwright test' });
    expect(probe.pythonTestSurface).toEqual({ present: false, sources: [] });
    expect(probe.lintConfig).toBeNull();
  });

  it('exposes the root lint config on the probe', async () => {
    const worktree = await makeWorktree({ 'biome.json': '{}' });
    expect((await probeWorktree(worktree)).lintConfig).toEqual({
      linter: 'biome',
      configPath: 'biome.json',
      format: 'json',
      executable: false,
    });
  });

  it('carries the Python test-surface fact when config and convention surfaces exist', async () => {
    const worktree = await makeWorktree({
      'pyproject.toml': '[project]\nname = "x"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      'tests/test_x.py': 'def test_x(): pass\n',
    });

    const probe = await probeWorktree(worktree);

    expect(probe.pythonTestSurface).toEqual({ present: true, sources: ['pyproject.toml', 'tests/'] });
  });

  it('reports absent package.json with no scripts', async () => {
    const probe = await probeWorktree(await makeWorktree({ 'index.html': '<main>clean</main>' }));
    expect(probe.packageJson).toEqual({ status: 'absent' });
    expect(probe.scripts).toEqual({});
  });

  it('reports an unreadable package.json (directory) with the recorded error', async () => {
    const worktree = await makeWorktree();
    await mkdir(join(worktree, 'package.json'));
    const probe = await probeWorktree(worktree);
    expect(probe.packageJson).toEqual({ status: 'unreadable', error: expect.anything() });
    expect(probe.scripts).toEqual({});
  });

  it('reports an unreadable package.json (parse error) and still walks HTML files', async () => {
    const worktree = await makeWorktree({ 'package.json': '{not json', 'a.html': '<main>clean</main>' });

    const probe = await probeWorktree(worktree);

    expect(probe.packageJson.status).toBe('unreadable');
    expect(probe.htmlFiles).toEqual(['a.html']);
    expect(probe.scripts).toEqual({});
  });

  it('detects the first existing Playwright config file in canonical order', async () => {
    const worktree = await makeWorktree({
      'playwright.config.js': 'export default {};\n',
      'playwright.config.ts': 'export default { use: { headless: false } };\n',
    });

    const probe = await probeWorktree(worktree);

    expect(probe.playwrightConfigFiles).toEqual(['playwright.config.ts', 'playwright.config.js']);
    expect(probe.playwrightConfigContents['playwright.config.ts']).toContain('headless: false');
    expect(probe.playwrightConfigContents['playwright.config.js']).toContain('export default');
  });
});

describe('detectPythonTestSurface', () => {
  const PY_TEST = 'def test_x(): pass\n';
  it.each<[string, Record<string, string>, PythonTestSurfaceSource[]]>([
    [
      'a pyproject.toml pytest section',
      { 'pyproject.toml': '[project]\nname = "x"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' },
      ['pyproject.toml'],
    ],
    ['a pyproject.toml without the pytest section', { 'pyproject.toml': '[project]\nname = "x"\n' }, []],
    ['pytest.ini by existence alone', { 'pytest.ini': '[pytest]\n' }, ['pytest.ini']],
    ['a setup.cfg [tool:pytest] section', { 'setup.cfg': '[metadata]\nname = x\n\n[tool:pytest]\n' }, ['setup.cfg']],
    ['a setup.cfg without it', { 'setup.cfg': '[metadata]\nname = x\n' }, []],
    ['a tox.ini [pytest] section', { 'tox.ini': '[tox]\nenvlist = py312\n\n[pytest]\n' }, ['tox.ini']],
    ['a tox.ini without it', { 'tox.ini': '[tox]\nenvlist = py312\n' }, []],
    ['tests/test_*.py', { 'tests/test_app.py': PY_TEST }, ['tests/']],
    ['nested tests/**/test_*.py', { 'tests/unit/test_deep.py': PY_TEST }, ['tests/']],
    ['tests/ without test files', { 'tests/helper.py': 'def helper(): pass\n' }, []],
    ['the ADR-0081 .factory/tests/ location', { '.factory/tests/test_x.py': PY_TEST }, ['.factory/tests/']],
    ['top-level test_*.py', { 'test_main.py': PY_TEST }, ['test_*.py']],
    [
      'several surfaces, in canonical order',
      { 'pyproject.toml': '[tool.pytest.ini_options]\n', 'tests/test_a.py': PY_TEST },
      ['pyproject.toml', 'tests/'],
    ],
    ['a plain workspace', { 'main.py': 'print(1)\n', 'README.md': '# x' }, []],
    [
      'tests only inside generated and venv directories',
      { 'tests/__pycache__/test_cached.py': PY_TEST, 'tests/.venv/test_vendored.py': PY_TEST },
      [],
    ],
  ])('reports %s', async (_label, files, sources) => {
    const surface: PythonTestSurface = await detectPythonTestSurface(await makeWorktree(files));
    expect(surface).toEqual({ present: sources.length > 0, sources });
  });
});

describe('countPlaceholderLinks', () => {
  it('returns 0 for empty and placeholder-free HTML', () => {
    expect(countPlaceholderLinks('')).toBe(0);
    expect(countPlaceholderLinks('<a href="https://example.com">ok</a>')).toBe(0);
  });

  it('counts placeholder links, including multiple on one line and across lines', () => {
    expect(countPlaceholderLinks('<a href="#">x</a>')).toBe(1);
    expect(countPlaceholderLinks('<a href="#">x</a>\n<a href="#">y</a>\n<a href="https://e.com">ok</a>')).toBe(2);
  });
});

describe('findHtmlFiles', () => {
  it('returns sorted relative paths, skipping generated-output directories whose HTML (like a coverage report embedding href="#" source) would be false placeholder-link positives', async () => {
    const worktree = await makeWorktree({
      'z.html': '<main>z</main>',
      'a/nested.html': '<main>nested</main>',
      'node_modules/lib.html': '<a href="#">x</a>',
      'coverage/report.html': '<a href="#">y</a>',
      'dist/out.html': '<a href="#">z</a>',
    });

    const files = await findHtmlFiles(worktree);

    expect(files).toEqual(['a/nested.html', 'z.html']);
  });

  it('returns an empty list for a worktree with no HTML files', async () => {
    const worktree = await makeWorktree({ 'index.ts': 'export {};' });

    expect(await findHtmlFiles(worktree)).toEqual([]);
  });
});

describe('partitionHtmlFiles', () => {
  const files = ['design/a.html', 'designer/b.html', 'docs/a.html', 'docs/x/b.html', 'index.html', 'src/docs/c.html'];

  it('splits files matched by a ** glob from the ones still scanned, keeping order', () => {
    expect(partitionHtmlFiles(files, ['docs/**'])).toEqual({
      scanned: ['design/a.html', 'designer/b.html', 'index.html', 'src/docs/c.html'],
      ignored: ['docs/a.html', 'docs/x/b.html'],
    });
  });

  it('treats a pattern without glob characters as a directory prefix, not a string prefix', () => {
    for (const prefix of ['design', 'design/']) {
      expect(partitionHtmlFiles(files, [prefix]).ignored).toEqual(['design/a.html']);
    }
  });

  it('matches a leading **/ glob at any depth', () => {
    expect(partitionHtmlFiles(['a/b/mock.html', 'mock.html', 'mockup.html'], ['**/mock.html']).ignored).toEqual([
      'a/b/mock.html',
      'mock.html',
    ]);
  });

  it('ignores nothing for an empty list', () => {
    expect(partitionHtmlFiles(files, [])).toEqual({ scanned: files, ignored: [] });
  });
});

describe('fileExists', () => {
  it.each([
    ['scripts/verify.sh', true],
    ['no-such-file', false],
    ['scripts', false],
  ])('%s -> %s', async (path, expected) => {
    const worktree = await makeWorktree({ 'scripts/verify.sh': 'exit 0' });
    expect(await fileExists(join(worktree, path))).toBe(expected);
  });
});

const lint = (linter: LintConfigProbe['linter'], configPath: string, format: LintConfigProbe['format']) => ({
  linter,
  configPath,
  format,
  executable: format === 'executable',
});

describe('detectLintConfig', () => {
  it.each<[string, Record<string, string>, LintConfigProbe | null]>([
    [
      'oxlint JSON',
      { '.oxlintrc.json': '{ "rules": {} }\n', 'package.json': '{}' },
      lint('oxlint', '.oxlintrc.json', 'json'),
    ],
    [
      'oxlint TS',
      { 'oxlint.config.ts': 'export default { rules: {} };\n' },
      lint('oxlint', 'oxlint.config.ts', 'executable'),
    ],
    ['ESLint flat', { 'eslint.config.js': 'export default [];\n' }, lint('eslint', 'eslint.config.js', 'executable')],
    ['Biome', { 'biome.json': '{ "linter": { "enabled": true } }\n' }, lint('biome', 'biome.json', 'json')],
    ['biome.jsonc', { 'biome.jsonc': '{}' }, lint('biome', 'biome.jsonc', 'json')],
    ['.eslintrc.yml as static yaml', { '.eslintrc.yml': 'root: true\n' }, lint('eslint', '.eslintrc.yml', 'yaml')],
    [
      'a legacy extensionless .eslintrc as yaml',
      { '.eslintrc': '{ "root": true }\n' },
      lint('eslint', '.eslintrc', 'yaml'),
    ],
    [
      'oxlint over eslint (candidate order is precedence)',
      { '.oxlintrc.json': '{}', 'eslint.config.js': 'export default [];\n' },
      lint('oxlint', '.oxlintrc.json', 'json'),
    ],
    ['nothing in a repo with no lint config', { 'package.json': '{}', 'src/index.ts': 'export {};\n' }, null],
    ['nothing when a candidate name is a directory', { 'eslint.config.js/keep.txt': 'x' }, null],
    ['nothing for configs nested in subdirectories', { 'packages/a/eslint.config.js': 'export default [];\n' }, null],
  ])('detects %s', async (_label, files, expected) => {
    const result = await detectLintConfig(await makeWorktree(files));
    expect(result).toEqual(expected);
    expect(isAbsolute(result?.configPath ?? '')).toBe(false);
  });

  it('never evaluates an executable config, since loading a TS/JS config runs its code', async () => {
    const g = globalThis as Record<string, unknown>;
    const cjs =
      "globalThis.__lintConfigEvaluated = true; require('node:fs').writeFileSync(require('node:path').join(__dirname, 'EVALUATED'), 'x'); throw new Error('evaluated');\n";
    const esm =
      "import { writeFileSync } from 'node:fs';\nglobalThis.__lintConfigEvaluated = true;\nwriteFileSync(import.meta.dirname + '/EVALUATED', 'x');\nthrow new Error('evaluated');\n";
    const worktree = await makeWorktree({ 'oxlint.config.ts': esm, 'eslint.config.js': cjs });

    expect(await detectLintConfig(worktree)).toEqual(lint('oxlint', 'oxlint.config.ts', 'executable'));
    expect(await fileExists(join(worktree, 'EVALUATED'))).toBe(false);
    expect(g.__lintConfigEvaluated).toBeUndefined();
  });

  it('returns null for a nonexistent worktree', async () => {
    expect(await detectLintConfig(join(tmpdir(), 'checker-probe-test-does-not-exist'))).toBeNull();
  });
});
