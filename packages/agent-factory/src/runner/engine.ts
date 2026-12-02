import type { RunFailureKind, RunOutcomeKind } from '../contracts/run-events.js';
import { gateName, type WorkflowAgent } from '../contracts/workflow.js';
import type { HarnessResolver } from '../harness/registry.js';
import {
  type AgentRole,
  type CodingHarness,
  HarnessError,
  type HarnessRequest,
  type HarnessResult,
} from '../harness/types.js';
import { commandsOnBase } from './base-red.js';
import { type RunEventEmitter, RunInterruptedError, safeSummary } from './events.js';
import { commandGateEnv, evaluateGate, type GateContext, type GateResult } from './gates.js';
import { git } from './git.js';
import type { RunLimits } from './limits.js';
import type { BranchPusher, GateCommandRunner, WorkflowGithub, WorkflowPr } from './ports.js';
import type { ResolvedGate, ResolvedStep, WorkflowBundle } from './resolver.js';
import { shipBranch } from './ship.js';
import {
  type GateFailureDetail,
  renderFailuresBlock,
  renderIssueBlock,
  renderTemplate,
  type TemplateVars,
  type WorkflowWork,
} from './template.js';

export const DEFAULT_AGENT_TIMEOUT_MINUTES = 60;

export interface EngineState {
  nextStep: number;
  rounds: Record<string, number>;
  attempts: Record<string, number>;
  pr?: WorkflowPr;
  lastCompleted?: string;
}

export interface EngineOptions {
  bundle: WorkflowBundle;
  writer: RunEventEmitter;
  stopping?: () => boolean;
  limits: RunLimits;
  repoDir: string;
  repo: string;
  branch: string;
  baseSha: string;
  baseBranch: string;
  work: WorkflowWork;
  specPath: string;
  specFile: string;
  standards: string;
  harnessFor: HarnessResolver;
  github?: WorkflowGithub;
  runCommand: GateCommandRunner;
  push: BranchPusher;
  state: EngineState;
  checkpoint: (afterStep: string) => Promise<void>;
  env?: Record<string, string>;
  now?: () => number;
}

export interface EngineResult {
  outcome: RunOutcomeKind;
  kind?: RunFailureKind;
  reason?: string;
  pr?: WorkflowPr;
}

interface StepFailure {
  kind: string;
  message: string;
  resetAt?: string;
}

type StepOutcome =
  | { status: 'ok' }
  | { status: 'gates'; failures: GateFailureDetail[] }
  | { status: 'stop'; result: EngineResult; failure: StepFailure };

class GateProviderFailure extends Error {
  constructor(readonly failure: StepFailure) {
    super(failure.message);
  }
}

function providerFailure(err: unknown): StepFailure {
  if (!(err instanceof HarnessError)) return { kind: 'error', message: safeSummary((err as Error).message) };
  const { kind, message, resetAt } = err.failure;
  return { kind, message: safeSummary(message), ...(resetAt ? { resetAt } : {}) };
}

function escalation(output: string): string | undefined {
  return /^ESCALATE:\s*(.+)$/m.exec(output)?.[1];
}

export class WorkflowEngine {
  private pending: GateFailureDetail[] = [];
  private readonly now: () => number;

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? Date.now;
  }

  private guard(): void {
    if (this.o.stopping?.()) throw new RunInterruptedError();
  }

  private vars(): TemplateVars {
    return {
      issue: renderIssueBlock(this.o.work),
      repo: this.o.repo,
      branch: this.o.branch,
      specPath: this.o.specPath,
      standards: this.o.standards,
      failures: renderFailuresBlock(this.pending),
    };
  }

  private timeoutMs(minutes: number): number {
    const remaining = this.o.limits.remainingMs();
    const ms = minutes * 60_000;
    return remaining === undefined ? ms : Math.max(1000, Math.min(ms, remaining));
  }

  private async callAgent(
    agent: WorkflowAgent,
    prompt: string,
    timeoutMs: number,
    role: AgentRole,
    ctx: { step: string; attempt: number },
  ): Promise<{ result: HarnessResult } | { failure: StepFailure }> {
    let harness: CodingHarness;
    try {
      harness = this.o.harnessFor(agent.harness);
    } catch (err) {
      return { failure: { kind: 'error', message: safeSummary((err as Error).message) } };
    }
    const request: HarnessRequest = {
      model: agent.model,
      prompt,
      worktree: this.o.repoDir,
      timeoutMs,
      role,
      step: ctx.step,
      specPath: this.o.specPath,
      ...(agent.effort ? { effort: agent.effort } : {}),
      ...(agent.subagents ? { subagents: agent.subagents } : {}),
      ...(this.o.env ? { env: this.o.env } : {}),
    };
    let result: HarnessResult;
    try {
      const notices = (await harness.preflight?.(request)) ?? [];
      for (const message of notices) this.o.writer.emit('log', { level: 'warn', message }, ctx);
      result = await harness.run(request);
    } catch (err) {
      if (err instanceof RunInterruptedError) throw err;
      return { failure: providerFailure(err) };
    }
    this.o.writer.emit(
      'agent',
      {
        harness: agent.harness,
        model: agent.model,
        role,
        ...(agent.subagents ? { subagents: agent.subagents.length } : {}),
        summary: `${result.output.length} characters of output`,
      },
      ctx,
    );
    if (result.usage) {
      const cost = result.usage.costUsd ?? 0;
      this.o.limits.addUsd(cost);
      this.o.writer.emit(
        'usage',
        {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          ...(result.usage.costUsd === undefined ? {} : { costUsd: cost }),
          totalUsd: this.o.limits.spentUsd,
        },
        ctx,
      );
    }
    return { result };
  }

  private gateContext(ctx: { step: string; attempt: number }): GateContext {
    return {
      repoDir: this.o.repoDir,
      baseSha: this.o.baseSha,
      baseBranch: this.o.baseBranch,
      vars: this.vars(),
      runCommand: this.o.runCommand,
      github: this.o.github,
      pr: this.o.state.pr,
      headSha: () => git(this.o.repoDir, ['rev-parse', 'HEAD']),
      remainingMs: () => this.o.limits.remainingMs(),
      runReview: async (agent, prompt, timeoutMs) => {
        const called = await this.callAgent(agent, prompt, timeoutMs, 'review', ctx);
        if ('failure' in called) throw new GateProviderFailure(called.failure);
        return called.result.output;
      },
    };
  }

  private async checkBase(gate: ResolvedGate, result: GateResult): Promise<GateResult> {
    if (gate.type !== 'command' || result.commands === undefined) return result;
    const base = await commandsOnBase({
      repoDir: this.o.repoDir,
      baseSha: this.o.baseSha,
      commands: result.commands,
      timeoutMs: this.timeoutMs(gate.timeoutMinutes ?? 30),
      run: this.o.runCommand,
      label: gate.name,
      env: commandGateEnv(this.vars()),
    });
    if (base.verdict !== 'fails-on-base') return result;
    return { ...result, verdict: 'blocked', summary: `${result.summary}; ${base.summary}` };
  }

  private async runGates(step: ResolvedStep, attempt: number): Promise<StepOutcome> {
    const ctx = { step: step.id, attempt };
    const failures: GateFailureDetail[] = [];
    const gateContext = this.gateContext(ctx);
    for (const gate of step.gates ?? []) {
      this.guard();
      const name = gateName(gate);
      if (gate.type === 'review' && failures.length > 0) {
        this.o.writer.emit('gate.started', { gate: name, type: gate.type }, ctx);
        this.o.writer.emit(
          'gate.finished',
          {
            gate: name,
            type: gate.type,
            verdict: 'skipped',
            summary: `skipped ${name}: an earlier gate in this step failed`,
            durationMs: 0,
          },
          ctx,
        );
        continue;
      }
      this.o.writer.emit('gate.started', { gate: name, type: gate.type }, ctx);
      const started = this.now();
      let result: GateResult;
      try {
        result = await evaluateGate(gate, gateContext);
      } catch (err) {
        if (!(err instanceof GateProviderFailure)) throw err;
        this.o.writer.emit(
          'gate.finished',
          { gate: name, type: gate.type, verdict: 'fail', summary: err.message, durationMs: this.now() - started },
          ctx,
        );
        return {
          status: 'stop',
          result: { outcome: 'failed', kind: 'provider', reason: err.message },
          failure: err.failure,
        };
      }
      if (result.verdict === 'fail' && attempt === 1) {
        this.guard();
        result = await this.checkBase(gate, result);
      }
      this.o.writer.emit(
        'gate.finished',
        {
          gate: name,
          type: gate.type,
          verdict: result.verdict,
          summary: result.summary,
          durationMs: this.now() - started,
        },
        ctx,
      );
      if (result.verdict === 'blocked') {
        const reason = `${name} fails on the base commit too: ${result.summary}`;
        return {
          status: 'stop',
          result: { outcome: 'blocked', kind: 'base-red', reason },
          failure: { kind: 'base-red', message: reason },
        };
      }
      if (result.verdict === 'fail')
        failures.push({ gate: name, detail: `${result.summary}\n\n${result.detail ?? ''}`.trim() });
    }
    return failures.length > 0 ? { status: 'gates', failures } : { status: 'ok' };
  }

  private async runAgentStep(step: Extract<ResolvedStep, { kind: 'agent' }>, attempt: number): Promise<StepOutcome> {
    const prompt = renderTemplate(step.prompt.text, this.vars());
    const timeoutMs = this.timeoutMs(step.timeoutMinutes ?? DEFAULT_AGENT_TIMEOUT_MINUTES);
    const called = await this.callAgent(step.agent, prompt, timeoutMs, 'step', { step: step.id, attempt });
    this.pending = [];
    if ('failure' in called) {
      return {
        status: 'stop',
        result: { outcome: 'failed', kind: 'provider', reason: called.failure.message },
        failure: called.failure,
      };
    }
    const question = escalation(called.result.output);
    if (question !== undefined) {
      const reason = `the agent escalated: ${question}`;
      return {
        status: 'stop',
        result: { outcome: 'blocked', kind: 'gate', reason },
        failure: { kind: 'escalate', message: reason },
      };
    }
    return this.runGates(step, attempt);
  }

  private async runShipStep(step: Extract<ResolvedStep, { kind: 'ship' }>, attempt: number): Promise<StepOutcome> {
    const ctx = { step: step.id, attempt };
    const shipped = await shipBranch({
      repoDir: this.o.repoDir,
      branch: this.o.branch,
      baseSha: this.o.baseSha,
      baseBranch: this.o.baseBranch,
      work: this.o.work,
      specFile: this.o.specFile,
      workflowId: this.o.bundle.workflow.id,
      workflowSha: this.o.bundle.sha256,
      draft: step.pr?.draft ?? true,
      merge: step.pr?.merge ?? 'none',
      github: this.o.github,
      push: this.o.push,
      existingPr: this.o.state.pr,
      log: (level, message) => this.o.writer.emit('log', { level, message }, ctx),
    });
    if (!shipped.ok) {
      return {
        status: 'stop',
        result: { outcome: 'failed', kind: shipped.kind, reason: shipped.reason },
        failure: { kind: shipped.kind, message: shipped.reason },
      };
    }
    if (this.o.state.pr === undefined) {
      this.o.writer.emit('artifact', { name: 'pull-request', url: shipped.pr.url }, ctx);
    }
    this.o.state.pr = shipped.pr;
    return this.runGates(step, attempt);
  }

  private runStep(step: ResolvedStep, attempt: number): Promise<StepOutcome> {
    if (step.kind === 'agent') return this.runAgentStep(step, attempt);
    if (step.kind === 'ship') return this.runShipStep(step, attempt);
    return this.runGates(step, attempt);
  }

  private reworkOrFail(step: ResolvedStep, failures: GateFailureDetail[], attempt: number): EngineResult | number {
    const names = failures.map((f) => f.gate);
    if (step.onFail === undefined) {
      return { outcome: 'failed', kind: 'gate', reason: `${step.id} failed: ${names.join(', ')}` };
    }
    const { rework, maxRounds } = step.onFail;
    const round = (this.o.state.rounds[step.id] ?? 0) + 1;
    if (round > maxRounds) {
      return {
        outcome: 'failed',
        kind: 'rework-exhausted',
        reason: `${step.id} still failing after ${maxRounds} rework round(s): ${names.join(', ')}`,
      };
    }
    this.o.state.rounds[step.id] = round;
    this.o.writer.emit(
      'rework',
      { from: step.id, target: rework, round, maxRounds, gates: names },
      { step: step.id, attempt },
    );
    this.pending = failures;
    return this.o.bundle.workflow.steps.findIndex((s) => s.id === rework);
  }

  async run(): Promise<EngineResult> {
    const steps = this.o.bundle.workflow.steps;
    while (this.o.state.nextStep < steps.length) {
      this.guard();
      const breach = this.o.limits.check();
      if (breach) return { outcome: 'failed', kind: breach.kind, reason: breach.reason, pr: this.o.state.pr };
      const step = steps[this.o.state.nextStep];
      const attempt = (this.o.state.attempts[step.id] ?? 0) + 1;
      this.o.state.attempts[step.id] = attempt;
      const ctx = { step: step.id, attempt };
      const started = this.now();
      this.o.writer.emit('step.started', { kind: step.kind, label: step.label }, ctx);
      const outcome = await this.runStep(step, attempt);
      const durationMs = this.now() - started;
      if (outcome.status === 'stop') {
        this.o.writer.emit('step.finished', { ok: false, durationMs, failure: outcome.failure }, ctx);
        return { ...outcome.result, pr: this.o.state.pr };
      }
      if (outcome.status === 'gates') {
        const message = `gates failed: ${outcome.failures.map((f) => f.gate).join(', ')}`;
        this.o.writer.emit('step.finished', { ok: false, durationMs, failure: { kind: 'gate', message } }, ctx);
        const next = this.reworkOrFail(step, outcome.failures, attempt);
        if (typeof next !== 'number') return { ...next, pr: this.o.state.pr };
        this.o.state.nextStep = next;
        continue;
      }
      this.o.writer.emit('step.finished', { ok: true, durationMs }, ctx);
      this.o.state.lastCompleted = step.id;
      this.o.state.nextStep += 1;
      await this.o.checkpoint(step.id);
    }
    return this.o.state.pr ? { outcome: 'pr-open', pr: this.o.state.pr } : { outcome: 'completed' };
  }
}
