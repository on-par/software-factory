import { describe, expect, it } from 'vitest';

import {
  ACCEPTED_NYGARD,
  CLASSIC_NYGARD,
  MADR,
  REJECTED_NYGARD,
  SUPERSEDED_NYGARD,
  WITH_EXTRA_SECTION,
} from './__fixtures__/adrs.js';
import { AdrKitError } from './adr.js';
import { NYGARD_CONVENTION } from './convention.js';
import { detectConvention, inferConvention, parseAdr, tryParseAdr } from './parse.js';

describe('parseAdr — ACCEPTED_NYGARD', () => {
  it('parses number, title, status, date, and non-empty sections', () => {
    const adr = parseAdr(ACCEPTED_NYGARD);
    expect(adr.number).toBe(1);
    expect(adr.title).toBe('Use fixture ADRs to test the kit');
    expect(adr.status).toBe('Accepted');
    expect(adr.date).toBe('2026-07-16');
    expect(adr.context.length).toBeGreaterThan(0);
    expect(adr.decision.length).toBeGreaterThan(0);
    expect(adr.consequences.length).toBeGreaterThan(0);
    expect(adr.references).toHaveLength(2);
    expect(adr.references[0].url).toBeDefined();
    expect(adr.references[1].url).toBeDefined();
  });
});

describe('parseAdr — fixtures', () => {
  it.each([
    ['SUPERSEDED_NYGARD', SUPERSEDED_NYGARD, { status: 'Superseded by ADR-0007' }],
    ['REJECTED_NYGARD', REJECTED_NYGARD, { status: 'Rejected', references: [] }],
    ['CLASSIC_NYGARD', CLASSIC_NYGARD, { number: 1, status: 'Accepted', date: '2026-07-16' }],
    ['MADR', MADR, { status: 'accepted', date: '2026-07-16' }],
  ])('parses %s', (_name, source, expected) => {
    expect(parseAdr(source)).toMatchObject(expected);
  });

  it('maps MADR section names', () => {
    const adr = parseAdr(MADR);
    expect(adr.context.length).toBeGreaterThan(0);
    expect(adr.decision.length).toBeGreaterThan(0);
  });
});

describe('parseAdr — WITH_EXTRA_SECTION', () => {
  it('preserves an unrecognised heading in extraSections and sectionOrder', () => {
    const adr = parseAdr(WITH_EXTRA_SECTION);
    expect(adr.sectionOrder).toContain('Alternatives Considered');
    expect(adr.extraSections).toHaveLength(1);
    expect(adr.extraSections[0].heading).toBe('Alternatives Considered');
    expect(adr.extraSections[0].body.length).toBeGreaterThan(0);
  });
});

describe('parseAdr — leniency and edge cases', () => {
  it('parses a title-only document leniently', () => {
    const adr = parseAdr('# Title only');
    expect(adr.number).toBeUndefined();
    expect(adr.status).toBe('');
    expect(adr.date).toBe('');
    expect(adr.context).toBe('');
    expect(adr.sectionOrder).toEqual([]);
  });

  it('falls back to the filename for the number when the H1 carries none', () => {
    const adr = parseAdr('# Title', { filename: '0042-x.md' });
    expect(adr.number).toBe(42);
  });

  it('throws AdrKitError with code parse when there is no H1', () => {
    expect(() => parseAdr('no h1 here')).toThrow(expect.objectContaining({ name: AdrKitError.name, code: 'parse' }));
  });
});

describe('parseAdr — polynomial ReDoS guards (CodeQL #62-#66)', () => {
  const pad = ' '.repeat(50_000);
  const cases: Array<[string, string]> = [
    ['ADR-prefix H1', `# ADR-1:${pad}\r`],
    ['numbered-dot H1', `# 1.${pad}\r`],
    ['plain H1', `#${pad}\u2028`],
    ['preamble Status line', `# T\n\nStatus${pad}:${pad}\r`],
    ['section heading', `# T\n\n##${pad}\r`],
    ['reference line', `# T\n\n## References\n\n-${pad}\r`],
  ];

  it.each(cases)('parses a hostile %s in linear time', (_name, source) => {
    const started = performance.now();
    parseAdr(source);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('still treats a whitespace-only heading as an empty-titled section', () => {
    const adr = parseAdr('# T\n\n## Context\n\nbody\n\n##   \n\nmore\n');
    expect(adr.context).toBe('body');
    expect(adr.extraSections).toEqual([{ heading: '', body: 'more' }]);
  });

  it('still reads a whitespace-only ADR title as empty, keeping the number', () => {
    const adr = parseAdr('# ADR-0004:   \n');
    expect(adr.number).toBe(4);
    expect(adr.title).toBe('');
  });

  it('still reads a Status value with spaces around the colon', () => {
    expect(parseAdr('# T\n\nStatus :   Accepted  \n').status).toBe('Accepted');
  });
});

describe('tryParseAdr', () => {
  it('returns ok:true with the adr and convention on success', () => {
    expect(tryParseAdr(ACCEPTED_NYGARD)).toMatchObject({
      ok: true,
      adr: { status: 'Accepted' },
      convention: { titleStyle: 'adr-prefix' },
    });
  });

  it('returns ok:false with the thrown message on failure', () => {
    expect(tryParseAdr('no h1 here')).toEqual({ ok: false, errors: ['adr has no H1 title'] });
  });
});

describe('inferConvention', () => {
  it.each([
    [
      'ACCEPTED_NYGARD',
      ACCEPTED_NYGARD,
      { titleStyle: 'adr-prefix', metaStyle: 'bullet-list', metaBullet: '- ', eol: '\n' },
    ],
    ['CLASSIC_NYGARD', CLASSIC_NYGARD, { titleStyle: 'numbered-dot', metaStyle: 'sections', metaBullet: '' }],
    [
      'MADR',
      MADR,
      { metaStyle: 'frontmatter', contextLabel: 'Context and Problem Statement', decisionLabel: 'Decision Outcome' },
    ],
  ])('infers the convention of %s', (_name, source, expected) => {
    expect(inferConvention(source)).toMatchObject(expected);
  });
});

describe('detectConvention', () => {
  it.each([[[]], [['garbage']]])('returns NYGARD_CONVENTION for %j', (sources) => {
    expect(detectConvention(sources)).toEqual(NYGARD_CONVENTION);
  });

  it.each([[[MADR, MADR, ACCEPTED_NYGARD]], [[MADR, ACCEPTED_NYGARD]]])(
    'returns the modal convention, breaking ties toward the first document (case %#)',
    (sources) => {
      expect(detectConvention(sources).metaStyle).toBe('frontmatter');
    },
  );
});
