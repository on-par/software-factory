import { describe, expect, it } from 'vitest';

import {
  adrFilename,
  adrNumberFromFilename,
  adrSlug,
  findDuplicateAdrNumbers,
  formatAdrNumber,
  nextAdrNumber,
  nextAdrNumberFromFilenames,
} from './numbering.js';

describe('number formatting and parsing', () => {
  it.each([
    [1, undefined, '0001'],
    [1, 2, '01'],
    [12345, 4, '12345'],
  ])('formatAdrNumber(%i, %s) is %s', (n, width, expected) => {
    expect(formatAdrNumber(n, width)).toBe(expected);
  });

  it.each([
    ['0003-my-decision.md', 3],
    ['1.my-decision.md', 1],
    ['docs/adr/0007-x.md', 7],
    ['docs\\adr\\0009-y.md', 9],
    ['README.md', undefined],
    ['', undefined],
  ])('adrNumberFromFilename(%j) is %s', (filename, expected) => {
    expect(adrNumberFromFilename(filename)).toBe(expected);
  });

  it('nextAdrNumber returns one past the max, or 1 for none', () => {
    expect(nextAdrNumber([])).toBe(1);
    expect(nextAdrNumber([1, 3, 2])).toBe(4);
    expect(nextAdrNumberFromFilenames([])).toBe(1);
    expect(nextAdrNumberFromFilenames(['0001-a.md', '0003-b.md', 'README.md'])).toBe(4);
  });

  it.each([
    ['Use X Instead Of Y', 'use-x-instead-of-y'],
    ['  Hello, World!!  ', 'hello-world'],
    ['Boss–worker–checker pipeline', 'boss-worker-checker-pipeline'],
    ['Boss—worker—checker pipeline', 'boss-worker-checker-pipeline'],
  ])('adrSlug(%j) is %s', (title, slug) => {
    expect(adrSlug(title)).toBe(slug);
  });

  it('adrFilename combines the padded number and slug', () => {
    expect(adrFilename(5, 'Use X')).toBe('0005-use-x.md');
    expect(adrFilename(5, 'Use X', 2)).toBe('05-use-x.md');
  });
});

describe('findDuplicateAdrNumbers', () => {
  it.each([[['0001-a.md', '0002-b.md']], [[]], [['README.md', 'README.md', '0001-a.md']]])(
    'returns [] for %j',
    (names) => {
      expect(findDuplicateAdrNumbers(names)).toEqual([]);
    },
  );

  it('reports one pair with sorted filenames', () => {
    expect(findDuplicateAdrNumbers(['0002-b.md', '0001-a.md', '0002-a.md'])).toEqual([
      { number: 2, filenames: ['0002-a.md', '0002-b.md'] },
    ]);
  });

  it('reports multiple groups sorted by number', () => {
    expect(
      findDuplicateAdrNumbers(['0005-z.md', '0003-b.md', '0005-a.md', '0003-a.md', '0005-m.md', '0004-x.md']),
    ).toEqual([
      { number: 3, filenames: ['0003-a.md', '0003-b.md'] },
      { number: 5, filenames: ['0005-a.md', '0005-m.md', '0005-z.md'] },
    ]);
  });
});
