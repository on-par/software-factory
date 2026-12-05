import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { findViolations } from '../packages/agent-factory/scripts/check-boundaries.js';

describe('agent-factory boundary (ADR-0001)', () => {
  it('imports and lists no other monorepo package, so core depending on it cannot form a cycle', () => {
    expect(findViolations(resolve(import.meta.dirname, '../packages/agent-factory')).violations).toEqual([]);
  });
});
