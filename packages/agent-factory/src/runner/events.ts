import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  RUN_EVENTS_VERSION,
  type RunEvent,
  type RunEventData,
  type RunEventKind,
  RunEventSchema,
} from '../contracts/run-events.js';

import { redactPath, redactSecrets, redactUrl } from '../support/redact.js';

export type RunEventSink = (line: string) => void;

export const SUMMARY_MAX_CHARS = 2000;
const SANITIZED_KEYS = new Set(['summary', 'message', 'reason', 'source', 'brief', 'label']);

function truncate(text: string): string {
  return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS - 3)}...` : text;
}

export function safeSummary(text: string): string {
  return truncate(redactSecrets(text));
}

export function safeUrl(text: string): string {
  return truncate(redactUrl(text));
}

function sanitizeString(value: string, key: string | undefined): string {
  if (key === 'url') return safeUrl(value);
  if (key === 'path') return truncate(redactPath(value));
  return key !== undefined && SANITIZED_KEYS.has(key) ? safeSummary(value) : truncate(value);
}

function sanitize(value: unknown, key?: string): unknown {
  if (typeof value === 'string') return sanitizeString(value, key);
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, k)]));
  }
  return value;
}

export class RunEventFinishedError extends Error {
  constructor(kind: string) {
    super(`run already finished; refusing to emit ${kind}`);
    this.name = 'RunEventFinishedError';
  }
}

export class RunInterruptedError extends Error {
  constructor() {
    super('the run was stopped by a signal');
    this.name = 'RunInterruptedError';
  }
}

export interface RunEventWriterOptions {
  run: string;
  sink: RunEventSink;
  startSeq?: number;
  now?: () => Date;
}

export interface RunEventContext {
  step?: string;
  attempt?: number;
}

export class RunEventWriter {
  private nextSeq: number;
  private done = false;
  readonly run: string;

  constructor(private readonly options: RunEventWriterOptions) {
    this.run = options.run;
    this.nextSeq = options.startSeq ?? 1;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  get finished(): boolean {
    return this.done;
  }

  emit<K extends RunEventKind>(kind: K, data: RunEventData<K>, context: RunEventContext = {}): RunEvent {
    if (this.done) throw new RunEventFinishedError(kind);
    const event = RunEventSchema.parse({
      v: RUN_EVENTS_VERSION,
      seq: this.nextSeq,
      ts: (this.options.now?.() ?? new Date()).toISOString(),
      run: this.run,
      kind,
      ...(context.step === undefined ? {} : { step: context.step }),
      ...(context.attempt === undefined ? {} : { attempt: context.attempt }),
      data: sanitize(data),
    });
    this.options.sink(`${JSON.stringify(event)}\n`);
    this.nextSeq += 1;
    if (kind === 'run.finished') this.done = true;
    return event;
  }
}

export type RunEventEmitter = Pick<RunEventWriter, 'emit'>;

export function fileEventSink(path: string): RunEventSink {
  mkdirSync(dirname(path), { recursive: true });
  return (line) => appendFileSync(path, line);
}

export function lastSeqInFile(path: string): number {
  if (!existsSync(path)) return 0;
  let last = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const seq = (JSON.parse(line) as { seq?: unknown }).seq;
      if (typeof seq === 'number' && seq > last) last = seq;
    } catch {
      continue;
    }
  }
  return last;
}
