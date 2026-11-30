import { describe, expect, it } from 'vitest';
import { defaultSchemaFields } from './index.js';

describe('defaults-runtime', () => {
  it('pins defaultSchemaFields values', () => {
    expect(defaultSchemaFields).toEqual({
      mergeAdmin: false,
      processGroupGraceMs: 5000,
      adrMandate: false,
      workspaceBackend: 'host',
      trackerKind: 'github',
      ciComment: 'Set FACTORY_SKIP_CI=1 to skip waiting for GitHub Actions CI before merging',
    });
  });
});
