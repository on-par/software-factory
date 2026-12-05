import { describe, expect, it } from 'vitest';

import { CUSTOM_CHECKER_KIND, GATE_KINDS } from './gate-kinds.js';
import { listBuiltInCheckers } from './index.js';

describe('GATE_KINDS', () => {
  const isGateKind = (v: unknown): boolean => (GATE_KINDS as readonly unknown[]).includes(v);

  it.each(['command', 'review', 'file', 'diff', 'ci'])("accepts agent-factory's gate type id %s", (id) => {
    expect(isGateKind(id)).toBe(true);
  });

  it.each(['llm', 'human', 'agent', 'checks', 'ship', 'Command', '', ' ci'])('rejects %j', (id) => {
    expect(isGateKind(id)).toBe(false);
  });

  it('holds exactly five distinct kinds', () => {
    expect(new Set(GATE_KINDS).size).toBe(5);
    expect(GATE_KINDS).toHaveLength(5);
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
