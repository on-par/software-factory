import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  CONTRACT_JSON_SCHEMA_FILES,
  type ContractJsonSchemaFile,
  contractJsonSchema,
} from '../src/contracts/json-schemas.js';

const outDir = new URL('../schemas/', import.meta.url);

for (const file of Object.keys(CONTRACT_JSON_SCHEMA_FILES) as ContractJsonSchemaFile[]) {
  writeFileSync(new URL(file, outDir), `${JSON.stringify(contractJsonSchema(file), null, 2)}\n`);
  process.stdout.write(`wrote ${fileURLToPath(new URL(file, outDir))}\n`);
}
