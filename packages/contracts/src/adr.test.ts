import { describe, expect, it } from 'vitest';

import { AdrDraftSchema } from './adr.js';
import { deserialize, serialize } from './serde.js';

const validDraft = {
  title: 'Record architecture decisions in docs/adr',
  context: 'Decisions made during PLAN evaporate into spec prose and are never recorded.',
  decision: 'SHIP materializes PLAN-emitted ADR drafts as Accepted ADRs via @on-par/adr-kit.',
  consequences: 'Future PLAN runs can read prior decisions back; a bad draft is refused, not written.',
  status: 'proposed' as const,
  references: [{ text: 'Issue #482', url: 'https://github.com/on-par/software-factory/issues/482' }],
};

describe('AdrDraftSchema', () => {
  it('round-trips a fully populated draft', () => {
    expect(deserialize(AdrDraftSchema, serialize(AdrDraftSchema, validDraft))).toEqual(validDraft);
  });

  it('defaults status, references and prose fields when omitted', () => {
    const { title } = validDraft;
    expect(AdrDraftSchema.parse({ title })).toEqual({
      title,
      context: '',
      decision: '',
      consequences: '',
      status: 'proposed',
      references: [],
    });
  });

  it.each<[Record<string, unknown>, Record<string, unknown>]>([
    [{ status: 'accepted' }, { status: 'accepted' }],
    [{ references: null }, { references: [] }],
    [{ references: [{ text: 'internal note' }] }, { references: [{ text: 'internal note' }] }],
  ])('parses %j', (patch, expected) => {
    expect(AdrDraftSchema.parse({ ...validDraft, ...patch })).toEqual({ ...validDraft, ...expected });
  });

  it.each<Record<string, unknown>>([
    { title: '' },
    { title: undefined },
    { references: [{ text: '' }] },
    { status: 'accepted-ish' },
  ])('rejects %j', (patch) => {
    expect(() => AdrDraftSchema.parse({ ...validDraft, ...patch })).toThrow();
  });
});
