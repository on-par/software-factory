import { describe, expect, it } from 'vitest';

import { AdrKitError, createAdr, matchKnownField, normalizeStatus, supersededBy } from './adr.js';

describe('normalizeStatus', () => {
  it.each(['Proposed', 'Accepted', 'Rejected', 'Deprecated', 'Superseded'])('recognizes %s', (value) => {
    expect(normalizeStatus(value)).toBe(value);
  });

  it.each([
    ['accepted', 'Accepted'],
    ['Superseded by ADR-0007', 'Superseded'],
    ['wat', undefined],
  ])('normalizes %j to %s', (raw, expected) => {
    expect(normalizeStatus(raw)).toBe(expected);
  });
});

describe('supersededBy', () => {
  it.each([
    ['Superseded by ADR-0007', 7],
    ['Superseded', undefined],
    ['Accepted', undefined],
  ])('reads %j as %s', (status, expected) => {
    expect(supersededBy(status)).toBe(expected);
  });
});

describe('createAdr', () => {
  it('fills defaults for an unspecified input', () => {
    const adr = createAdr({ title: 'Use X' });
    expect(adr).toEqual({
      number: undefined,
      title: 'Use X',
      status: 'Proposed',
      date: '',
      context: '',
      decision: '',
      consequences: '',
      references: [],
      sectionOrder: [],
      extraSections: [],
    });
  });

  it('honors overrides', () => {
    const input = {
      number: 5,
      title: 'Use X',
      status: 'Accepted',
      date: '2026-07-25',
      context: 'ctx',
      decision: 'dec',
      consequences: 'cons',
      references: [{ text: 'ref', marker: '-' as const }],
    };
    expect(createAdr(input)).toEqual({ ...input, sectionOrder: [], extraSections: [] });
  });
});

describe('matchKnownField', () => {
  it.each([
    ['Status', 'status'],
    ['Date', 'date'],
    ['Context', 'context'],
    ['Context and Problem Statement', 'context'],
    ['Decision', 'decision'],
    ['Decision Outcome', 'decision'],
    ['Consequences', 'consequences'],
    ['References', 'references'],
    ['Links', 'references'],
  ])('maps %s to %s', (heading, field) => {
    expect(matchKnownField(heading)).toBe(field);
  });

  it.each(['Decision Drivers', 'Alternatives Considered'])('does not map %s', (heading) => {
    expect(matchKnownField(heading)).toBeUndefined();
  });
});

describe('AdrKitError', () => {
  it('carries name and code', () => {
    const error = new AdrKitError('boom', 'parse');
    expect(error.name).toBe('AdrKitError');
    expect(error.code).toBe('parse');
    expect(error.message).toBe('boom');
    expect(error).toBeInstanceOf(Error);
  });
});
