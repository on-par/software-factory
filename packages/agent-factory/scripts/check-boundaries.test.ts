import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../src/support/temp-dirs.js';
import { findViolations, runCheck } from './check-boundaries.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const scope = '@on-par';
const up = '..';

function fakePackage(files: Record<string, string>): string {
  const root = join(temps.makeSync('agent-factory-boundary-'), 'packages', 'agent-factory');
  const all = { 'package.json': JSON.stringify({ name: '@on-par/agent-factory' }), ...files };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe('check-boundaries', () => {
  it('finds no violations in this package', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const { files, violations } = findViolations(root);
    expect(violations).toEqual([]);
    expect(files).toBeGreaterThan(20);
  });

  it('flags monorepo package imports, escaping relative imports, manifest dependencies and tsconfig links', () => {
    const root = fakePackage({
      'src/a.ts': `import { x } from '${scope}/factory-core';\nimport y from '${up}/${up}/core/src/y.js';\n`,
      'src/b.ts': `export * from '${scope}/contracts';\nconst z = await import('${scope}/factory-config');\n`,
      'src/ok.ts': `import { a } from './a.js';\nimport { z } from 'zod';\nimport self from '${scope}/agent-factory/schemas/x.json';\n`,
      'scripts/c.ts': `import '${up}/${up}/${up}/scripts/eval.js';\n`,
      'tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json' }),
      'package.json': JSON.stringify({ name: '@on-par/agent-factory', dependencies: { '@on-par/contracts': '1' } }),
    });
    const found = findViolations(root).violations.map((v) => `${v.file}:${v.line}`);
    expect(found.sort()).toEqual(
      [
        'package.json:1',
        'scripts/c.ts:1',
        'src/a.ts:1',
        'src/a.ts:2',
        'src/b.ts:1',
        'src/b.ts:2',
        'tsconfig.json:1',
      ].sort(),
    );
  });

  const imp = 'import';
  const req = 'require';
  const createReq = ['create', 'Require'].join('');
  const metaResolve = ['import', 'meta', 'resolve'].join('.');
  const manifest = (dependencies: Record<string, string>) =>
    JSON.stringify({ name: '@on-par/agent-factory', dependencies });
  const tsconfig = (config: Record<string, unknown>) => JSON.stringify(config);

  it.each([
    ['a file: dependency', { 'package.json': manifest({ core: 'file:../core' }) }, /core points at file:\.\.\/core/],
    ['a link: dependency', { 'package.json': manifest({ core: 'link:../core' }) }, /points at link:/],
    ['a workspace: dependency', { 'package.json': manifest({ core: 'workspace:*' }) }, /points at workspace:\*/],
    [
      'an npm: alias to a monorepo package',
      { 'package.json': manifest({ core: `npm:${scope}/core@1` }) },
      /npm:@on-par/,
    ],
    ['a relative path dependency', { 'package.json': manifest({ core: `${up}/core` }) }, /points at \.\.\/core/],
    ['a ./ path dependency', { 'package.json': manifest({ core: './vendor/core' }) }, /points at \.\/vendor/],
    [
      'a non-literal dynamic import',
      { 'src/a.ts': `const m = 'zod';\nawait ${imp}(m);\n` },
      /^import\(\) with a non-literal/,
    ],
    [
      'a template-literal dynamic import',
      { 'src/a.ts': `await ${imp}(\`./\${name}.js\`);\n` },
      /^import\(\) with a non-literal/,
    ],
    ['a non-literal require', { 'src/a.ts': `const m = ${req}(name);\n` }, /^require\(\) with a non-literal/],
    ['a module factory', { 'src/a.ts': `const r = ${createReq}(x);\n` }, /Require loads modules/],
    ['a module resolver', { 'src/a.ts': `const u = ${metaResolve}('x');\n` }, /meta\.resolve loads modules/],
    ['an escaping literal require', { 'src/a.ts': `const m = ${req}('${up}/${up}/x.js');\n` }, /relative import/],
    [
      'a non-relative tsconfig extends',
      { 'tsconfig.json': tsconfig({ extends: '@tsconfig/node24' }) },
      /extends @tsconfig\/node24, a package/,
    ],
    [
      'a tsconfig paths target outside',
      { 'tsconfig.json': tsconfig({ compilerOptions: { paths: { x: [`${up}/${up}/core/src`] } } }) },
      /paths maps x to/,
    ],
    [
      'a tsconfig paths key for a monorepo package',
      { 'tsconfig.json': tsconfig({ compilerOptions: { paths: { [`${scope}/core`]: ['./src/core.ts'] } } }) },
      /paths maps @on-par\/core, a monorepo package/,
    ],
    [
      'a tsconfig baseUrl outside',
      { 'tsconfig.json': tsconfig({ compilerOptions: { baseUrl: `${up}/${up}` } }) },
      /baseUrl \.\.\/\.\. is outside/,
    ],
    [
      'tsconfig rootDirs outside',
      { 'tsconfig.json': tsconfig({ compilerOptions: { rootDirs: ['src', `${up}/core/src`] } }) },
      /rootDirs lists \.\.\/core\/src/,
    ],
    [
      'tsconfig include outside',
      { 'tsconfig.json': tsconfig({ include: ['src/**/*', `${up}/core/src/**/*`] }) },
      /include lists \.\.\/core/,
    ],
    [
      'tsconfig files outside',
      { 'tsconfig.json': tsconfig({ files: [`${up}/core/src/index.ts`] }) },
      /files lists \.\.\/core/,
    ],
    [
      'an alias in vitest.config.ts',
      { 'vitest.config.ts': `export default { resolve: { alias: { x: '/elsewhere' } } };\n` },
      /alias entries/,
    ],
  ])('flags %s', (_name, files, message) => {
    const { violations } = findViolations(fakePackage(files));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toMatch(message);
  });

  it('accepts literal dynamic loads, registry versions and tsconfig fields that stay inside the package', () => {
    const root = fakePackage({
      'src/a.ts': `const z = await ${imp}('zod');\nconst y = ${req}('./b.js');\n`,
      'package.json': manifest({ zod: '^4.0.0', yaml: 'npm:yaml@2' }),
      'tsconfig.json': tsconfig({
        extends: './tsconfig.base.json',
        include: ['src/**/*'],
        files: ['src/a.ts'],
        compilerOptions: { baseUrl: '.', paths: { '#src/*': ['./src/*'] }, rootDirs: ['src'] },
      }),
      'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
    });
    expect(findViolations(root).violations).toEqual([]);
  });

  it('prints each violation and exits 1, or prints OK and exits 0', () => {
    const lines: string[] = [];
    expect(runCheck(fakePackage({ 'src/a.ts': `import '${scope}/factory-cli';\n` }), (l) => lines.push(l))).toBe(1);
    expect(lines[0]).toMatch(/^src\/a\.ts:1: imports @on-par\/factory-cli/);
    expect(lines.at(-1)).toMatch(/FAIL \(1 violation/);
    const ok: string[] = [];
    expect(runCheck(fakePackage({ 'src/a.ts': "import 'zod';\n" }), (l) => ok.push(l))).toBe(0);
    expect(ok[0]).toMatch(/^check-boundaries: OK/);
  });
});
