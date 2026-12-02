import { describe, expect, it } from 'vitest';

import {
  CriterionTracesToSchema,
  formatIntentStatementId,
  formatParentCriterionId,
  INTENT_STATEMENT_ID_PATTERN,
  IntentStatementIdSchema,
  isIntentStatementId,
  isParentCriterionId,
  TracesToSchema,
} from './trace.js';

describe('formatIntentStatementId', () => {
  it.each([
    ['problem', 1, 'INT-PROBLEM-01'],
    ['nonGoals', 12, 'INT-NONGOALS-12'],
    ['problem', 100, 'INT-PROBLEM-100'],
    ['problem', 0, 'INT-PROBLEM-01'],
    ['problem', -3, 'INT-PROBLEM-01'],
    ['problem', 2.9, 'INT-PROBLEM-02'],
  ])('mints %s #%d as %s, matching the pattern', (dimension, ordinal, id) => {
    expect(formatIntentStatementId(dimension, ordinal)).toBe(id);
    expect(INTENT_STATEMENT_ID_PATTERN.test(id)).toBe(true);
    expect(isIntentStatementId(id)).toBe(true);
  });
});

describe('intent statement id validation', () => {
  it('IntentStatementIdSchema round-trips a well-formed ID', () => {
    expect(IntentStatementIdSchema.parse('INT-SCOPE-01')).toBe('INT-SCOPE-01');
  });

  it.each(['nope', 'INT-scope-01', 'INT-SCOPE-1'])('IntentStatementIdSchema rejects %s', (value) => {
    expect(() => IntentStatementIdSchema.parse(value)).toThrow();
  });

  it.each(['x', 42, null, undefined])('isIntentStatementId(%j) is false', (value) => {
    expect(isIntentStatementId(value)).toBe(false);
  });

  it('TracesToSchema parses an empty array and rejects a malformed member or a parent id', () => {
    expect(TracesToSchema.parse([])).toEqual([]);
    expect(() => TracesToSchema.parse(['INT-SCOPE-01', 'nope'])).toThrow();
    expect(() => TracesToSchema.parse(['P1'])).toThrow();
  });
});

describe('parent criterion ids (#3105)', () => {
  it('mints P<n> from a 1-based ordinal', () => {
    expect(formatParentCriterionId(3)).toBe('P3');
  });

  it('recognises P ids and rejects look-alikes', () => {
    expect(isParentCriterionId('P1')).toBe(true);
    expect(isParentCriterionId('P12')).toBe(true);
    for (const bad of ['P0', 'p1', 'INT-PROBLEM-01', undefined]) expect(isParentCriterionId(bad)).toBe(false);
  });

  it('CriterionTracesToSchema accepts intent and parent ids, rejects anything else', () => {
    expect(CriterionTracesToSchema.parse(['INT-PROBLEM-01', 'P1'])).toEqual(['INT-PROBLEM-01', 'P1']);
    expect(() => CriterionTracesToSchema.parse(['P1', '#375'])).toThrow();
  });
});
