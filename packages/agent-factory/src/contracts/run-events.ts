import { z } from 'zod';

export const RUN_EVENTS_VERSION = 1 as const;
export const RUN_EVENT_KINDS = [
  'run.started',
  'step.started',
  'step.finished',
  'gate.started',
  'gate.finished',
  'rework',
  'agent',
  'usage',
  'artifact',
  'checkpoint',
  'log',
  'run.finished',
] as const;
export const RUN_OUTCOMES = ['pr-open', 'completed', 'failed', 'blocked', 'stopped', 'interrupted'] as const;
export const GATE_VERDICTS = ['pass', 'fail', 'blocked', 'skipped'] as const;
export const STEP_KINDS = ['agent', 'checks', 'ship'] as const;
export const RUN_FAILURE_KINDS = [
  'budget',
  'timeout',
  'gate',
  'rework-exhausted',
  'provider',
  'no-diff',
  'ship',
  'base-red',
  'signal',
  'error',
] as const;

export type RunEventKind = (typeof RUN_EVENT_KINDS)[number];
export type RunOutcomeKind = (typeof RUN_OUTCOMES)[number];
export type GateVerdict = (typeof GATE_VERDICTS)[number];
export type RunFailureKind = (typeof RUN_FAILURE_KINDS)[number];

const Summary = z.string().max(2000);
const Count = z.number().int().nonnegative();
const Usd = z.number().nonnegative();

export const StepFailureSchema = z.strictObject({
  kind: z.string().min(1),
  message: Summary,
  resetAt: z.iso.datetime().optional(),
});

const RunEventDataSchemas = {
  'run.started': z.strictObject({
    runner: z.strictObject({ version: z.string().min(1) }),
    workflow: z.strictObject({
      id: z.string().min(1),
      name: Summary,
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      source: Summary,
      steps: z
        .array(z.strictObject({ id: z.string().min(1), kind: z.enum(STEP_KINDS) }))
        .min(1)
        .max(12),
    }),
    work: z.strictObject({ issue: z.number().int().positive().optional(), brief: Summary.optional() }),
    repo: Summary.optional(),
    branch: z.string().min(1),
    baseSha: z.string().min(1),
    resumedFrom: z.strictObject({ step: z.string().min(1), seq: z.number().int().positive() }).optional(),
  }),
  'step.started': z.strictObject({ kind: z.enum(STEP_KINDS), label: Summary }),
  'step.finished': z.strictObject({ ok: z.boolean(), durationMs: Count, failure: StepFailureSchema.optional() }),
  'gate.started': z.strictObject({ gate: z.string().min(1), type: z.string().min(1) }),
  'gate.finished': z.strictObject({
    gate: z.string().min(1),
    type: z.string().min(1),
    verdict: z.enum(GATE_VERDICTS),
    summary: Summary.optional(),
    durationMs: Count,
  }),
  rework: z.strictObject({
    from: z.string().min(1),
    target: z.string().min(1),
    round: z.number().int().positive(),
    maxRounds: z.number().int().positive(),
    gates: z.array(z.string().min(1)),
  }),
  agent: z.strictObject({
    harness: z.string().min(1),
    model: z.string().min(1),
    role: z.enum(['step', 'review']),
    subagents: Count.optional(),
    summary: Summary.optional(),
  }),
  usage: z.strictObject({
    inputTokens: Count,
    outputTokens: Count,
    costUsd: Usd.optional(),
    totalUsd: Usd,
  }),
  artifact: z.strictObject({ name: z.string().min(1), path: Summary.optional(), url: Summary.optional() }),
  checkpoint: z.strictObject({
    ref: z.string().min(1),
    sha: z.string().min(1),
    afterStep: z.string().min(1),
    stateFile: Summary,
    reason: z.enum(['step', 'signal']),
  }),
  log: z.strictObject({ level: z.enum(['info', 'warn', 'error']), message: Summary }),
  'run.finished': z.strictObject({
    outcome: z.enum(RUN_OUTCOMES),
    kind: z.enum(RUN_FAILURE_KINDS).optional(),
    reason: Summary.optional(),
    pr: z.strictObject({ number: z.number().int().positive(), url: z.string().min(1) }).optional(),
    durationMs: Count,
    totalUsd: Usd,
  }),
} as const;

const envelope = {
  v: z.literal(RUN_EVENTS_VERSION),
  seq: z.number().int().positive(),
  ts: z.iso.datetime(),
  run: z.string().min(1),
  step: z.string().min(1).optional(),
  attempt: z.number().int().positive().optional(),
};

function eventSchema<K extends RunEventKind>(kind: K) {
  return z.strictObject({ ...envelope, kind: z.literal(kind), data: RunEventDataSchemas[kind] });
}

export const RunEventSchema = z.discriminatedUnion('kind', [
  eventSchema('run.started'),
  eventSchema('step.started'),
  eventSchema('step.finished'),
  eventSchema('gate.started'),
  eventSchema('gate.finished'),
  eventSchema('rework'),
  eventSchema('agent'),
  eventSchema('usage'),
  eventSchema('artifact'),
  eventSchema('checkpoint'),
  eventSchema('log'),
  eventSchema('run.finished'),
]);

export type RunEvent = z.infer<typeof RunEventSchema>;
export type RunEventOf<K extends RunEventKind> = Extract<RunEvent, { kind: K }>;
export type RunEventData<K extends RunEventKind> = RunEventOf<K>['data'];

export interface RunEventStreamReport {
  events: RunEvent[];
  errors: string[];
}

function parseLines(text: string, errors: string[]): RunEvent[] {
  const events: RunEvent[] = [];
  text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .forEach((line, index) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        errors.push(`line ${index + 1}: not JSON`);
        return;
      }
      const parsed = RunEventSchema.safeParse(raw);
      if (parsed.success) events.push(parsed.data);
      else errors.push(`line ${index + 1}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
    });
  return events;
}

function orderingErrors(events: RunEvent[]): string[] {
  const errors: string[] = [];
  let openStep: string | undefined;
  let segmentOpen = false;
  events.forEach((event, index) => {
    if (event.seq !== index + 1) errors.push(`seq ${event.seq} at position ${index + 1}: expected ${index + 1}`);
    if (index > 0 && event.run !== events[0].run) errors.push(`seq ${event.seq}: run id changed`);
    if (event.kind === 'run.started') {
      if (index > 0 && event.data.resumedFrom === undefined) {
        errors.push(`seq ${event.seq}: a later run.started must record resumedFrom`);
      }
      segmentOpen = true;
      openStep = undefined;
      return;
    }
    if (!segmentOpen) {
      errors.push(`seq ${event.seq}: ${event.kind} outside a run segment`);
      return;
    }
    if (event.kind === 'run.finished') {
      segmentOpen = false;
      openStep = undefined;
      return;
    }
    if (event.kind === 'step.started') {
      if (openStep !== undefined) errors.push(`seq ${event.seq}: step ${event.step} started inside step ${openStep}`);
      openStep = event.step;
      return;
    }
    if (event.kind === 'step.finished') {
      if (openStep !== event.step) errors.push(`seq ${event.seq}: step.finished for ${event.step} without its start`);
      openStep = undefined;
      return;
    }
    if (event.step !== undefined && openStep !== undefined && event.step !== openStep) {
      errors.push(`seq ${event.seq}: ${event.kind} for ${event.step} interleaved into step ${openStep}`);
    }
  });
  if (events.length === 0) return ['no events'];
  if (events[0].kind !== 'run.started') errors.push('first event is not run.started');
  const last = events[events.length - 1];
  if (last.kind !== 'run.finished') errors.push('last event is not run.finished');
  const finished = events.filter((e) => e.kind === 'run.finished');
  const terminal = finished.filter((e) => e.data.outcome !== 'interrupted');
  if (terminal.length > 1) errors.push(`${terminal.length} terminal run.finished events`);
  return errors;
}

export function checkRunEventStream(text: string): RunEventStreamReport {
  const errors: string[] = [];
  const events = parseLines(text, errors);
  return { events, errors: [...errors, ...orderingErrors(events)] };
}
