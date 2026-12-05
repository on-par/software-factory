import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const fromRoot = (rel: string): URL => new URL(`../${rel}`, import.meta.url);
const read = (rel: string): string => readFileSync(fromRoot(rel), 'utf8');

const ADR_DIR = 'docs/adr';
const ADR_FILE = readdirSync(fromRoot(ADR_DIR)).find((name) =>
  name.endsWith('-the-primitives-audit-uses-gas-city-s-three-question-primitive-test.md'),
);
const VERDICTS = new Set(['keep', 'merge', 'cut', 'add']);
const ANSWERS = new Set(['yes', 'no']);

interface VerdictRow {
  term: string;
  answers: string[];
  verdict: string;
  reason: string;
}

function contextTerms(context: string): string[] {
  return [...context.matchAll(/^### (.+)$/gm)].map((match) => match[1].trim());
}

function verdictRows(adr: string): VerdictRow[] {
  const section = adr.split(/^## Verdicts$/m)[1]?.split(/^## /m)[0] ?? '';
  return section
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, line.endsWith('|') ? -1 : undefined)
        .split('|')
        .map((cell) => cell.trim()),
    )
    .filter((cells) => cells[0] !== 'Term' && !/^-+$/.test(cells[0]))
    .map((cells) => ({
      term: cells[0],
      answers: cells.slice(1, 4),
      verdict: cells[4] ?? '',
      reason: cells[5] ?? '',
    }));
}

function verdictProblems(context: string, adr: string): string[] {
  const rows = verdictRows(adr);
  const byTerm = new Map(rows.map((row) => [row.term, row]));
  const problems = contextTerms(context)
    .filter((term) => !byTerm.has(term))
    .map((term) => `${term}: no verdict row`);
  for (const row of rows) {
    if (row.answers.length !== 3 || !row.answers.every((answer) => ANSWERS.has(answer))) {
      problems.push(`${row.term}: the three-question result must be yes or no in each column`);
      continue;
    }
    if (!VERDICTS.has(row.verdict)) problems.push(`${row.term}: verdict must be keep, merge, cut or add`);
    if (row.reason === '') problems.push(`${row.term}: no reason`);
    const allYes = row.answers.every((answer) => answer === 'yes');
    if ((row.verdict === 'keep' || row.verdict === 'add') && !allYes) {
      problems.push(`${row.term}: ${row.verdict} needs three yes answers`);
    }
    if (row.verdict === 'cut' && allYes) problems.push(`${row.term}: cut needs at least one no answer`);
  }
  return problems;
}

describe('primitive verdicts (#4384)', () => {
  it('every ### term in CONTEXT.md has a verdict row with the three-question result', () => {
    expect(ADR_FILE).toBeDefined();
    const context = read('CONTEXT.md');
    expect(contextTerms(context).length).toBeGreaterThan(0);
    expect(verdictProblems(context, read(`${ADR_DIR}/${ADR_FILE}`))).toEqual([]);
  });

  it('docs/architecture.md links the primitive-test ADR', () => {
    expect(read('docs/architecture.md')).toContain(`(adr/${ADR_FILE})`);
  });

  it('reports a term with no row and a row missing an answer', () => {
    const context = '### Claim\n\n### Lease\n';
    const adr = [
      '## Verdicts',
      '',
      '| Term | Atomic | Model-proof | Transport | Verdict | Reason |',
      '| ---- | ------ | ----------- | --------- | ------- | ------ |',
      '| Claim | yes | | yes | keep | A label CAS. |',
      '',
      '## Consequences',
    ].join('\n');
    expect(verdictProblems(context, adr)).toEqual([
      'Lease: no verdict row',
      'Claim: the three-question result must be yes or no in each column',
    ]);
  });

  it('reports a verdict that contradicts its answers', () => {
    const adr = [
      '## Verdicts',
      '| Term | Atomic | Model-proof | Transport | Verdict | Reason |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Steward | no | no | no | keep | Model judgment. |',
      '| Claim | yes | yes | yes | cut | A label CAS. |',
      '| Lease | yes | yes | yes | maybe | |',
    ].join('\n');
    expect(verdictProblems('### Steward\n### Claim\n### Lease\n', adr)).toEqual([
      'Steward: keep needs three yes answers',
      'Claim: cut needs at least one no answer',
      'Lease: verdict must be keep, merge, cut or add',
      'Lease: no reason',
    ]);
  });
});
