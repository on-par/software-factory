import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { WorkflowGateSchema } from '../packages/agent-factory/src/contracts/workflow.js';
import { GATE_KINDS } from '../packages/core/src/checkers/gate-kinds.js';

interface GateOption {
  properties: { type: { const: unknown } };
}

describe('gate kinds drift', () => {
  it("core's GATE_KINDS equals agent-factory's workflow gate types", () => {
    const { oneOf } = z.toJSONSchema(WorkflowGateSchema) as { oneOf: GateOption[] };
    const types = oneOf.map((option) => option.properties.type.const);

    expect(types).toHaveLength(GATE_KINDS.length);
    expect(new Set(types)).toEqual(new Set(GATE_KINDS));
  });
});
