import { z } from 'zod';

import { RunEventSchema } from './run-events.js';
import { WorkflowSchema } from './workflow.js';

export const CONTRACT_JSON_SCHEMA_FILES = {
  'workflow-v1.schema.json': () => z.toJSONSchema(WorkflowSchema, { io: 'input' }),
  'run-event-v1.schema.json': () => z.toJSONSchema(RunEventSchema, { io: 'input' }),
} as const;

export type ContractJsonSchemaFile = keyof typeof CONTRACT_JSON_SCHEMA_FILES;

export function contractJsonSchema(file: ContractJsonSchemaFile): Record<string, unknown> {
  return CONTRACT_JSON_SCHEMA_FILES[file]() as Record<string, unknown>;
}
