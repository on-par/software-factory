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
