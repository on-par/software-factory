export interface LimitBreach {
  kind: 'budget' | 'timeout';
  reason: string;
}

export interface RunLimitsOptions {
  maxUsd?: number;
  maxMinutes?: number;
  deadlineMs?: number;
  startedAtMs: number;
  activeMsBefore?: number;
  spentUsd?: number;
  now?: () => number;
}

const EPOCH_MS_FLOOR = 1e12;

export function parseDeadline(value: string, nowMs: number): number {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n >= EPOCH_MS_FLOOR ? n : nowMs + n;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`--deadline must be an ISO-8601 time or milliseconds: ${value}`);
  return parsed;
}

export class RunLimits {
  private spent: number;
  private readonly now: () => number;

  constructor(private readonly options: RunLimitsOptions) {
    this.spent = options.spentUsd ?? 0;
    this.now = options.now ?? Date.now;
  }

  get spentUsd(): number {
    return this.spent;
  }

  addUsd(amount: number): void {
    this.spent += amount;
  }

  activeMs(): number {
    return (this.options.activeMsBefore ?? 0) + Math.max(0, this.now() - this.options.startedAtMs);
  }

  private endMs(): number | undefined {
    const { maxMinutes, startedAtMs, activeMsBefore = 0 } = this.options;
    const ends = [
      this.options.deadlineMs,
      maxMinutes === undefined ? undefined : startedAtMs + maxMinutes * 60_000 - activeMsBefore,
    ].filter((v): v is number => v !== undefined);
    return ends.length === 0 ? undefined : Math.min(...ends);
  }

  remainingMs(): number | undefined {
    const end = this.endMs();
    return end === undefined ? undefined : Math.max(0, end - this.now());
  }

  check(): LimitBreach | null {
    const max = this.options.maxUsd;
    if (max !== undefined && this.spent >= max) {
      return { kind: 'budget', reason: `spent $${this.spent.toFixed(2)} of the $${max.toFixed(2)} limit` };
    }
    const remaining = this.remainingMs();
    if (remaining !== undefined && remaining <= 0)
      return { kind: 'timeout', reason: 'run time limit or deadline reached' };
    return null;
  }
}
