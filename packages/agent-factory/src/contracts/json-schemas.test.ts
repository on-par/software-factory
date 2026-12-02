import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CONTRACT_JSON_SCHEMA_FILES, type ContractJsonSchemaFile, contractJsonSchema } from './json-schemas.js';

const schemasDir = new URL('../../schemas/', import.meta.url);

describe('contract JSON Schemas', () => {
  it.each(Object.keys(CONTRACT_JSON_SCHEMA_FILES) as ContractJsonSchemaFile[])(
    '%s is checked in and matches the zod contract (regenerate: npm run gen:schemas --workspace @on-par/agent-factory)',
    (file) => {
      const checkedIn = JSON.parse(readFileSync(new URL(file, schemasDir), 'utf8')) as unknown;
      expect(checkedIn).toEqual(contractJsonSchema(file));
    },
  );

  it('rejects unknown workflow keys in the generated schema', () => {
    expect(contractJsonSchema('workflow-v1.schema.json')).toMatchObject({ additionalProperties: false });
  });
});
