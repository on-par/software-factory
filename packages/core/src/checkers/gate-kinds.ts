export const GATE_KINDS = ['command', 'review', 'file', 'diff', 'ci'] as const;

export type GateKind = (typeof GATE_KINDS)[number];

export const CUSTOM_CHECKER_KIND: GateKind = 'review';

export const FILE_KIND_NOTE = ' (closest kind: it reads the files, runs no command)';
