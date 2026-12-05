import { WorkflowSchema } from '@on-par/agent-factory';

const gateSchemas = WorkflowSchema['shape'].steps.element.options[0]['shape'].gates.unwrap().element.options;

export const GATE_KINDS = gateSchemas.map((gate) => gate['shape'].type.value);

export type GateKind = (typeof GATE_KINDS)[number];

export const CUSTOM_CHECKER_KIND: GateKind = 'review';

export const FILE_KIND_NOTE = ' (closest kind: it reads the files, runs no command)';
