import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempWorktrees } from '../test-support/temp-worktree.js';
import { CUSTOM_CHECKER_KIND, FILE_KIND_NOTE, GATE_KINDS } from './gate-kinds.js';
import { linksChecker, listBuiltInCheckers } from './index.js';

const { makeWorktree, cleanup } = createTempWorktrees('checker-gate-kinds-test-');

afterEach(async () => {
  await cleanup();
});

describe('GATE_KINDS', () => {
  const isGateKind = (v: unknown): boolean => (GATE_KINDS as readonly unknown[]).includes(v);

  it.each(['llm', 'human', 'agent', 'checks', 'ship', 'Command', '', ' ci'])('rejects %j', (id) => {
    expect(isGateKind(id)).toBe(false);
  });

  it("is exactly agent-factory's five gate type ids", () => {
    expect([...GATE_KINDS].sort()).toEqual(['ci', 'command', 'diff', 'file', 'review']);
  });
});

describe('built-in checker kinds (#4388)', () => {
  it('gives every checker and custom_<name> one of the gate kinds', () => {
    for (const c of listBuiltInCheckers()) expect(GATE_KINDS, c.name).toContain(c.kind);
    expect(GATE_KINDS).toContain(CUSTOM_CHECKER_KIND);
  });

  it('names the kind that matches how each checker decides', () => {
    const kindOf = Object.fromEntries(listBuiltInCheckers().map((c) => [c.name, c.kind]));
    expect(kindOf).toEqual({
      worker_output: 'diff',
      compile: 'command',
      tests: 'command',
      lint: 'command',
      links: 'file',
      accessibility: 'file',
      design_smells: 'review',
      app_smoke: 'command',
    });
    expect(CUSTOM_CHECKER_KIND).toBe('review');
  });
});

describe('links checker description', () => {
  const linksResult = async (html: string) => {
    const worktree = await makeWorktree({ 'index.html': html });
    return (await linksChecker({ worktree, specPath: join(worktree, 'spec.md'), constitutionBody: '' })).result;
  };

  it('names the placeholder link it fails on, not links that do not resolve', async () => {
    const description = listBuiltInCheckers().find((c) => c.name === 'links')?.description ?? '';

    expect(await linksResult('<a href="missing.html">gone</a><img src="nope.png">')).toBe('PASS');
    expect(description).not.toContain('resolve');
    expect(await linksResult('<a href="#">click</a>')).toBe('FAIL');
    expect(description).toContain('href="#"');
    expect(description.endsWith(FILE_KIND_NOTE)).toBe(true);
  });
});
