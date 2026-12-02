import { describe, expect, it } from 'vitest';

import { phaseOfTask } from './phase.js';

describe('phase attribution (#3126)', () => {
  it('maps readiness_judge to plan (#3467)', () => {
    expect(phaseOfTask('readiness_judge')).toBe('plan');
  });

  it('maps build_opencode, build_command, decompose and steward tasks to their phase', () => {
    expect(phaseOfTask('build_opencode')).toBe('build');
    expect(phaseOfTask('build_copilot')).toBe('build');
    expect(phaseOfTask('build_command')).toBe('build');
    expect(phaseOfTask('decompose')).toBe('plan');
    expect(phaseOfTask('steward')).toBe('ship');
  });

  it('returns null for unmapped task names, including Object.prototype keys', () => {
    expect(phaseOfTask('unknown')).toBeNull();
    expect(phaseOfTask('')).toBeNull();
    expect(phaseOfTask('constructor')).toBeNull();
    expect(phaseOfTask('readiness_enrich')).toBeNull();
  });
});
