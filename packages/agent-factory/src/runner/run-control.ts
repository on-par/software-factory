import type { RunEvent, RunEventData, RunEventKind } from '../contracts/run-events.js';
import { type RunEventContext, type RunEventEmitter, RunInterruptedError, type RunEventWriter } from './events.js';

export const INTERRUPTED_STEP_MESSAGE = 'stopped by a signal';

export interface StopSequence {
  kill: () => void;
  checkpoint: () => Promise<void>;
  finish: () => void;
}

interface OpenStep {
  step: string;
  attempt: number;
  startedAt: number;
}

export class RunControl {
  readonly events: RunEventEmitter;
  private openStep: OpenStep | undefined;
  private stopping: Promise<boolean> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly writer: RunEventWriter,
    private readonly now: () => number,
  ) {
    this.events = {
      emit: <K extends RunEventKind>(kind: K, data: RunEventData<K>, context?: RunEventContext) =>
        this.emitForEngine(kind, data, context),
    };
  }

  get stopped(): boolean {
    return this.stopping !== undefined;
  }

  get pendingStop(): Promise<boolean> | undefined {
    return this.stopping;
  }

  serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  stop(sequence: StopSequence): Promise<boolean> {
    this.stopping ??= this.runStop(sequence);
    return this.stopping;
  }

  private emitForEngine<K extends RunEventKind>(
    kind: K,
    data: RunEventData<K>,
    context: RunEventContext = {},
  ): RunEvent {
    if (this.stopping) throw new RunInterruptedError();
    const event = this.writer.emit(kind, data, context);
    if (kind === 'step.started' && context.step !== undefined) {
      this.openStep = { step: context.step, attempt: context.attempt ?? 1, startedAt: this.now() };
    } else if (kind === 'step.finished') {
      this.openStep = undefined;
    }
    return event;
  }

  private async runStop(sequence: StopSequence): Promise<boolean> {
    if (this.writer.finished) return false;
    sequence.kill();
    const open = this.openStep;
    if (open) {
      this.openStep = undefined;
      this.writer.emit(
        'step.finished',
        {
          ok: false,
          durationMs: Math.max(0, this.now() - open.startedAt),
          failure: { kind: 'signal', message: INTERRUPTED_STEP_MESSAGE },
        },
        { step: open.step, attempt: open.attempt },
      );
    }
    await this.serialize(sequence.checkpoint).catch((err: unknown) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const message = `could not save the signal checkpoint${typeof code === 'string' ? ` (${code})` : ''}`;
      this.writer.emit('log', { level: 'warn', message });
    });
    sequence.finish();
    return true;
  }
}
