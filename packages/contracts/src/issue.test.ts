import { describe, expect, it } from 'vitest';

import type { EngineeringReadyIssue, Epic, Story } from './issue.js';
import {
  CONTRACTS_SCHEMA_VERSION,
  EngineeringReadyIssueSchema,
  EpicSchema,
  IssueKindSchema,
  StorySchema,
} from './issue.js';
import { deserialize, serialize } from './serde.js';

const acceptanceCriterion = {
  name: 'Ships a green PR',
  given: ['a frozen spec'],
  when: ['the build phase runs'],
  then: ['CI is green'],
  tracesTo: [],
};

const verificationStep = { command: 'bash scripts/verify.sh', passWhen: 'all checks green' };

const baseIssue: EngineeringReadyIssue = {
  schemaVersion: CONTRACTS_SCHEMA_VERSION,
  kind: 'task' as const,
  title: 'Add the contracts package',
  problemStatement: 'There is no typed seam between proposer and writer apps.',
  inScope: ['packages/contracts'],
  outOfScope: ['proposer app'],
  acceptanceCriteria: [acceptanceCriterion],
  verification: [verificationStep],
  filesLikelyTouched: ['packages/contracts/src/index.ts'],
  labels: ['kernel'],
  tracesTo: [],
};

const story: Story = {
  ...baseIssue,
  kind: 'story' as const,
  role: 'factory operator',
  want: 'a typed contract package',
  soThat: 'proposer and writer apps share one schema',
  epic: 464,
};

const epic: Epic = {
  schemaVersion: CONTRACTS_SCHEMA_VERSION,
  kind: 'epic' as const,
  title: 'Kernel packages',
  why: 'Proposer and writer apps need a shared typed seam.',
  doneWhen: ['contracts, adr-kit, and repo-context all exist'],
  children: ['#466', '#467', '#468'],
  labels: ['epic'],
  tracesTo: [],
};

describe('issue contract schemas', () => {
  it.each(['epic', 'story', 'task', 'bug'])('IssueKindSchema accepts %s', (kind) => {
    expect(IssueKindSchema.parse(kind)).toBe(kind);
  });

  it.each<[string, unknown, () => unknown]>([
    [
      'issue',
      baseIssue,
      () => deserialize(EngineeringReadyIssueSchema, serialize(EngineeringReadyIssueSchema, baseIssue)),
    ],
    ['story', story, () => deserialize(StorySchema, serialize(StorySchema, story))],
    ['epic', epic, () => deserialize(EpicSchema, serialize(EpicSchema, epic))],
  ])('round-trips the %s fixture', (_label, value, roundTrip) => {
    expect(roundTrip()).toEqual(value);
  });

  it.each([
    ['unknown kind', () => IssueKindSchema.parse('spike')],
    ['empty inScope', () => EngineeringReadyIssueSchema.parse({ ...baseIssue, inScope: [] })],
    ['empty acceptanceCriteria', () => EngineeringReadyIssueSchema.parse({ ...baseIssue, acceptanceCriteria: [] })],
    ['story with kind task', () => StorySchema.parse({ ...story, kind: 'task' })],
    ['malformed epic tracesTo', () => EpicSchema.parse({ ...epic, tracesTo: ['nope'] })],
  ])('rejects %s', (_label, parse) => {
    expect(parse).toThrow();
  });

  it('defaults schemaVersion and tracesTo when omitted', () => {
    const { schemaVersion: _schemaVersion, tracesTo: _tracesTo, ...bare } = baseIssue;
    const parsed = EngineeringReadyIssueSchema.parse(bare);
    expect(parsed.schemaVersion).toBe(CONTRACTS_SCHEMA_VERSION);
    expect(parsed.tracesTo).toEqual([]);
  });

  it('parses a story with tracesTo referencing an intent statement', () => {
    expect(StorySchema.parse({ ...story, tracesTo: ['INT-PROBLEM-01'] }).tracesTo).toEqual(['INT-PROBLEM-01']);
  });

  it('keeps CONTRACTS_SCHEMA_VERSION at 1', () => {
    expect(CONTRACTS_SCHEMA_VERSION).toBe(1);
  });
});
