import { describe, expect, it } from 'vitest';

import { DEFAULT_RISK_RULES, parseRiskRules, RISK_TIERS, RiskRulesError } from './risk.js';

const rule = (extra: Record<string, unknown> = {}) => ({ id: 'r1', tier: 'low', globs: ['x'], ...extra });
const failure = (raw: unknown): RiskRulesError => {
  try {
    parseRiskRules(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(RiskRulesError);
    return err as RiskRulesError;
  }
  throw new Error('expected parseRiskRules to throw');
};

describe('parseRiskRules', () => {
  it('accepts DEFAULT_RISK_RULES', () => {
    const out = parseRiskRules(DEFAULT_RISK_RULES);
    expect(out).toEqual(DEFAULT_RISK_RULES);
    expect(out).not.toBe(DEFAULT_RISK_RULES);
  });

  it('accepts a minimal valid set with globs, patterns, a predicate function and refactorAllowlist', () => {
    const predicate = (p: string) => p.length > 3;
    const out = parseRiskRules({
      rules: [
        { id: 'a', tier: 'high', description: 'd', globs: ['a/**'], patterns: ['^b'] },
        { id: 'p', tier: 'med', predicate },
      ],
      refactorAllowlist: ['src/ok/**'],
    });
    expect(out.rules[0]).toEqual({ id: 'a', tier: 'high', description: 'd', globs: ['a/**'], patterns: ['^b'] });
    expect(out.rules[1]!.predicate).toBe(predicate);
    expect(out.refactorAllowlist).toEqual(['src/ok/**']);
  });

  it('rejects an invalid rule with an error naming the rule', () => {
    const err = failure({ rules: [{ id: 'bad-tier', tier: 'critical', globs: ['x'] }] });
    expect(err.message).toContain('"bad-tier"');
    expect(err.message).toContain('rules[0]');
    expect(err.message).toContain('low, med, high');
    expect(err.ruleId).toBe('bad-tier');
    expect(err.index).toBe(0);
    expect(RISK_TIERS).toEqual(['low', 'med', 'high']);
  });

  it.each<[unknown, string]>([
    [[], 'invalid risk rules: '],
    [null, 'invalid risk rules: '],
    [{ rules: {} }, '"rules" must be an array'],
    [{ rules: [], extra: 1 }, '"extra"'],
    [{ rules: [{ tier: 'low', globs: ['x'] }] }, 'at rules[0]'],
    [{ rules: [rule(), rule({ id: 'Bad_Id' })] }, '"Bad_Id" (rules[1])'],
    [{ rules: [rule({ id: 5 })] }, 'at rules[0]'],
    [{ rules: [rule({ nope: 1 })] }, 'unknown key "nope"'],
    [{ rules: [rule({ description: 3 })] }, 'description must be a string'],
    [{ rules: [rule({ globs: 'x' })] }, 'globs must be an array'],
    [{ rules: [rule({ patterns: 'x' })] }, 'patterns must be an array'],
    [{ rules: [rule({ globs: [''] })] }, 'non-empty strings'],
    [{ rules: [rule({ patterns: [1] })] }, 'non-empty strings'],
    [{ rules: [rule({ patterns: ['('] })] }, 'pattern "(" does not compile'],
    [
      { rules: [rule({ predicate: 'return true' })] },
      'predicate must be a function; string predicates from config are not evaluated',
    ],
    [{ rules: [rule({ predicate: 1 })] }, 'predicate must be a function'],
    [{ rules: [{ id: 'none', tier: 'low' }] }, 'at least one matcher'],
    [{ rules: [{ id: 'none', tier: 'low', globs: [] }] }, 'at least one matcher'],
    [{ rules: [], refactorAllowlist: 'x' }, 'refactorAllowlist'],
    [{ rules: [], refactorAllowlist: [''] }, 'refactorAllowlist'],
  ])('rejects %j', (raw, message) => {
    expect(failure(raw).message).toContain(message);
  });

  it('rejects a rule that is not an object without naming it', () => {
    const err = failure({ rules: ['x'] });
    expect(err.message).toContain('invalid risk rule at rules[0]: ');
    expect(err.ruleId).toBeUndefined();
  });

  it('rejects a duplicate id', () => {
    const err = failure({ rules: [rule(), rule()] });
    expect(err.message).toContain('duplicate id "r1"');
    expect(err.index).toBe(1);
  });

  it('does not mutate its input', () => {
    const input = { rules: [rule()] };
    const snapshot = structuredClone(input);
    parseRiskRules(input);
    expect(input).toEqual(snapshot);
  });
});

describe('DEFAULT_RISK_RULES', () => {
  it('has rules in every tier and unique ids', () => {
    const tiers = new Set(DEFAULT_RISK_RULES.rules.map((r) => r.tier));
    expect([...tiers].sort()).toEqual(['high', 'low', 'med']);
    const ids = DEFAULT_RISK_RULES.rules.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
