import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';
import { parseQueue, readQueue, rewriteQueueForDecomposition, validateQueue } from './index.js';

const tempDirs = createTempDirs();
afterEach(() => tempDirs.cleanup());

function queueFiles(queue: string, proposed?: string) {
  const dir = tempDirs.makeSync('factory-queue-');
  const queueFile = join(dir, 'queue');
  const proposedFile = join(dir, 'queue.proposed');
  writeFileSync(queueFile, queue);
  if (proposed !== undefined) writeFileSync(proposedFile, proposed);
  return { dir, queueFile, proposedFile };
}

describe('validateQueue', () => {
  it.each([
    ['a plain queue', 'app 5\napp 6\ninfra 7\n', [5, 6, 7]],
    ['comments and a trailing blank line', '# plan\napp 5\n# skip 9: vague\napp 6\n\n', [5, 6]],
    ['a blank line between entries', 'app 5\n\napp 6\n', [5, 6]],
    [
      'blank lines around the header, comments, and entries',
      '\n# Triage queue — constitution: default-code\n\n# c1\n# c2\n# c3\n# c4\n\ngreet 1\n\ngreet 2\n\n\n',
      [1, 2],
    ],
  ])('accepts %s', (_name, content, issues) => {
    expect(validateQueue(content)).toMatchObject({ ok: true, issues, errors: [] });
  });

  it('keeps original line numbers in errors after blank lines', () => {
    const result = validateQueue('# h\n\napp x\n');
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('line 3') && e.includes('malformed'))).toBe(true);
  });

  it.each(['', '# nothing\n', '\n  \n\t\n'])('rejects content with no entries: %j', (content) => {
    const result = validateQueue(content);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('queue has no issue entries');
  });

  it.each(['app five\n', 'justoneword\n', 'app 0\n'])('rejects a malformed entry: %j', (content) => {
    const result = validateQueue(content);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('malformed'))).toBe(true);
  });

  it('rejects duplicate issues but keeps the first parse', () => {
    const result = validateQueue('app 5\ninfra 5\n');
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('duplicate issue #5'))).toBe(true);
    expect(result.issues).toEqual([5]);
  });
});

describe('parseQueue', () => {
  it.each([
    [
      'a valid queue',
      'app 5\napp 6\ninfra 7\n',
      [
        { lane: 'app', issue: 5, lineNo: 1 },
        { lane: 'app', issue: 6, lineNo: 2 },
        { lane: 'infra', issue: 7, lineNo: 3 },
      ],
    ],
    [
      'comments, blank lines and surrounding whitespace',
      '# plan\n\n  app 5  \n',
      [{ lane: 'app', issue: 5, lineNo: 3 }],
    ],
    [
      'duplicate entries (dedup is an accept-time concern)',
      'app 5\ninfra 5\n',
      [
        { lane: 'app', issue: 5, lineNo: 1 },
        { lane: 'infra', issue: 5, lineNo: 2 },
      ],
    ],
    ['empty content', '', []],
    ['comment-only content', '# nothing\n', []],
    ['blank lines only', '\n\n', []],
    ['a large issue number', 'app 99999999\n', [{ lane: 'app', issue: 99999999, lineNo: 1 }]],
  ])('parses %s without diagnostics', (_name, content, entries) => {
    expect(parseQueue(content)).toEqual({ entries, diagnostics: [] });
  });

  it.each([['app abc\n'], ['justoneword\n'], ['app 0\n'], ['app 5 extra\n']])(
    'flags a malformed entry with a diagnostic: %s',
    (content) => {
      const result = parseQueue(content);
      expect(result.entries).toEqual([]);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0].lineNo).toBe(1);
      expect(result.diagnostics[0].message).toContain('malformed');
    },
  );

  it('skips malformed lines but keeps valid entries in a mixed file', () => {
    const result = parseQueue('# h\napp 1\nbad line here\napp 2\n');
    expect(result.entries.map((e) => e.issue)).toEqual([1, 2]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].lineNo).toBe(3);
  });
});

describe('readQueue', () => {
  it('returns empty entries and no proposedCount when the queue file is missing', () => {
    expect(readQueue(join(tempDirs.makeSync('factory-queue-'), 'queue'))).toEqual({ entries: [] });
  });

  it.each([
    ['reads entries', 'app 5\ninfra 6\n'],
    ['tolerates leading whitespace', '  app 5\n\tinfra 6\n'],
  ])('%s from an existing queue file', (_name, content) => {
    expect(readQueue(queueFiles(content).queueFile)).toEqual({
      entries: [
        { lane: 'app', issue: 5 },
        { lane: 'infra', issue: 6 },
      ],
    });
  });

  it('sets proposedCount only when the proposed queue file exists', () => {
    const withProposed = queueFiles('app 5\n', 'app 6\napp 7\n');
    expect(readQueue(withProposed.queueFile, withProposed.proposedFile)).toEqual({
      entries: [{ lane: 'app', issue: 5 }],
      proposedCount: 2,
    });
    const without = queueFiles('app 5\n');
    expect(readQueue(without.queueFile, without.proposedFile)).toEqual({ entries: [{ lane: 'app', issue: 5 }] });
  });

  it('de-duplicates repeated issues in the accepted queue, keeping the first lane', () => {
    expect(readQueue(queueFiles('app 5\ninfra 5\n').queueFile)).toEqual({ entries: [{ lane: 'app', issue: 5 }] });
  });
});

describe('rewriteQueueForDecomposition', () => {
  it.each([
    ['replaces the target with one line per child on the same lane', 'app 5\n', [10, 11], 'app 10\napp 11\n'],
    [
      'leaves other lanes, comments, and blank lines byte-identical',
      '# plan\napp 5\ninfra 7\n\n# trailer\n',
      [10, 11],
      '# plan\napp 10\napp 11\ninfra 7\n\n# trailer\n',
    ],
    ['preserves a file with no trailing newline', 'app 5', [10], 'app 10'],
    ['dedups a child already queued elsewhere', 'app 5\ninfra 10\n', [10, 11], 'app 11\ninfra 10\n'],
    ['still removes the entry when every child is already queued', 'app 5\ninfra 10\n', [10], 'infra 10\n'],
    ['removes a duplicate entry for the target issue', 'app 5\ninfra 5\n', [10], 'app 10\n'],
  ])('%s', (_name, content, childIssues, expected) => {
    expect(rewriteQueueForDecomposition(content, { issue: 5, childIssues })).toEqual({
      content: expected,
      changed: true,
    });
  });

  it.each([
    ['an issue absent from the queue', 'app 6\n', [10]],
    ['an empty childIssues list', 'app 5\n', []],
  ])('returns changed: false for %s', (_name, content, childIssues) => {
    expect(rewriteQueueForDecomposition(content, { issue: 5, childIssues })).toEqual({ content, changed: false });
  });
});
