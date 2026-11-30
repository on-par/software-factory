import { describe, expect, it, vi } from 'vitest';

import type { ModelsConfig } from '../config/index.js';
import type { AgentEvent } from '../harness/agent-events.js';
import { ModelRouter, type ModelExecutorContext } from '../router/index.js';
import { StubModelExecutor } from '../router/stub.js';
import type { CheckSummary } from '../types/index.js';
import {
  COMMAND_ROUTES as ROUTES,
  PLAN_OK,
  phaseMocks,
  runPolicy,
  runRequest,
  stubPorts,
} from './run-issue-test-helpers.js';
import { runIssue } from './run-issue.js';

const model = (provider: 'anthropic' | 'openai', harness: string) => ({
  provider,
  tier: 'worker' as const,
  costPerMtokInput: 0,
  costPerMtokOutput: 0,
  contextWindow: 1000,
  capabilities: [],
  envKey: null,
  harness,
});

const MODELS: ModelsConfig = {
  version: 1,
  models: {
    'claude-opus-5-5': model('anthropic', 'claude-cli'),
    'gpt-6-luna-high': model('openai', 'codex-cli'),
  },
  tiers: { worker: ['claude-opus-5-5', 'gpt-6-luna-high'] },
  failover: { triggers: [], maxRetries: 0, cooldownMs: 0 },
  routingRules: {},
  efforts: { 'claude-opus-5-5': 'high', 'gpt-6-luna-high': 'xhigh' },
};

const request = runRequest();
const policy = runPolicy({ models: MODELS, routes: ROUTES });

type Attribution = { plan: { model: string }; build: { model: string }; endedIn: string };
const SUMMARY: CheckSummary = { failures: 1, passes: 0, skips: 0, total: 1, results: [] };

type LogEvent = [string, string, { attribution: Attribution }];
type ModelByRouterTask = Record<string, string>;

function setup(resolve: ModelByRouterTask) {
  const router = new ModelRouter(MODELS, ROUTES);
  vi.spyOn(router, 'run').mockImplementation(async (task) => ({
    model: resolve[task] ?? 'claude-opus-5-5',
    output: '',
    exitCode: 0,
    attempts: [],
  }));
  const events: LogEvent[] = [];
  const log = (...args: unknown[]) => events.push(args as LogEvent);
  const { phases } = phaseMocks();
  const ports = stubPorts({ ...phases, router, events: () => log });
  return { ports, events, ...phases };
}

const callsOf = (events: LogEvent[], type: string) => events.filter((c) => c[0] === type);

describe('runIssue — plan/build attribution on terminal events (#3321)', () => {
  it('terminal events carry plan and build model and provider, and the phase fail is not a second terminal (ship-it #305 failover case)', async () => {
    const { ports, events, planPhase, buildPhase, checkPhase } = setup({
      plan: 'claude-opus-5-5',
      build_codex: 'gpt-6-luna-high',
    });
    planPhase.mockImplementation(async (opts) => {
      await opts.router.run('plan', 'p', {});
      return PLAN_OK;
    });
    buildPhase.mockImplementation(async (opts) => {
      await opts.router.run('build_codex', 'b', {});
      return { ok: true, model: 'gpt-6-luna-high', route: 'codex' };
    });
    checkPhase.mockImplementation(async (opts) => {
      opts.log('fail', 'checkers failed');
      return { passed: false, summary: SUMMARY, reworkRounds: 1, failureSignature: 'sig' };
    });

    const outcome = await runIssue(request, policy, ports);

    const expected = {
      plan: { model: 'claude-opus-5-5', provider: 'anthropic', effort: 'high' },
      build: { model: 'gpt-6-luna-high', provider: 'openai', effort: 'xhigh' },
      endedIn: 'check',
    };
    const fails = callsOf(events, 'fail');
    expect(fails).toHaveLength(1);
    for (const call of fails) expect(call[2].attribution).toEqual(expected);
    expect(outcome).toMatchObject({ state: 'parked', reason: 'fail', attribution: expected });
  });

  it('a PLAN-written escalate carries attribution.plan and endedIn plan with no build key', async () => {
    const { ports, events, planPhase } = setup({ plan: 'claude-opus-5-5' });
    planPhase.mockImplementation(async (opts) => {
      await opts.router.run('plan', 'p', {});
      opts.log('escalate', 'too big');
      return { ...PLAN_OK, ok: false, escalate: 'too big' };
    });

    const outcome = await runIssue(request, policy, ports);

    const attribution = callsOf(events, 'escalate')[0][2].attribution;
    expect(attribution.plan.model).toBe('claude-opus-5-5');
    expect(attribution.endedIn).toBe('plan');
    expect('build' in attribution).toBe(false);
    expect(outcome).toMatchObject({ state: 'escalated', attribution });
  });

  it('the rework model wins attribution.build when rework runs on another model', async () => {
    const { ports, events, buildPhase, checkPhase } = setup({
      build_claude: 'claude-opus-5-5',
      build_codex: 'gpt-6-luna-high',
    });
    buildPhase.mockImplementation(async (opts) => {
      await opts.router.run('build_claude', 'b', {});
      return { ok: true, model: 'claude-opus-5-5', route: 'claude' };
    });
    checkPhase.mockImplementation(async (opts) => {
      await opts.router.run('build_codex', 'rework', {});
      opts.log('fail', 'still failing');
      return { passed: false, summary: SUMMARY, reworkRounds: 1 };
    });

    await runIssue(request, policy, ports);

    const parked = callsOf(events, 'fail').at(-1)!;
    expect(parked[2].attribution.build.model).toBe('gpt-6-luna-high');
  });

  it('a model missing from the registry is attributed to provider unknown', async () => {
    const { ports, events, buildPhase, checkPhase } = setup({ build_codex: 'mystery-model' });
    buildPhase.mockImplementation(async (opts) => {
      await opts.router.run('build_codex', 'b', {});
      return { ok: true, model: 'mystery-model', route: 'codex' };
    });
    checkPhase.mockResolvedValue({ passed: false, summary: SUMMARY, reworkRounds: 0 });

    await runIssue(request, policy, ports);

    expect(callsOf(events, 'fail').at(-1)![2].attribution.build).toEqual({
      model: 'mystery-model',
      provider: 'unknown',
    });
  });

  it('a non-terminal event reaches the underlying log with exactly two arguments', async () => {
    const { ports, events, checkPhase } = setup({});
    checkPhase.mockImplementation(async (opts) => {
      opts.log('check', 'running checkers');
      return { passed: false, summary: SUMMARY, reworkRounds: 0 };
    });

    await runIssue(request, policy, ports);

    const call = callsOf(events, 'check').find((c) => c[1] === 'running checkers')!;
    expect(call).toHaveLength(2);
  });
});

describe('runIssue agent events (#4246)', () => {
  it('logs each agent event as agent-event in its phase and calls onAgentEvent', async () => {
    const event: AgentEvent = { phase: 'build', kind: 'text', summary: 'hi', at: '2026-01-01T00:00:00.000Z' };
    const effect = (ctx: ModelExecutorContext) => ctx.onAgentEvent?.(event);
    const router = new ModelRouter(
      MODELS,
      ROUTES,
      false,
      new StubModelExecutor({ scripts: { build_claude: [{ output: 'b', effect }] } }),
    );
    const { ports, planPhase, buildPhase } = setup({});
    planPhase.mockResolvedValue({ ...PLAN_OK, route: 'claude' });
    buildPhase.mockImplementation(async (opts) => {
      await opts.router.run('build_claude', 'b', {});
      return { ok: false, model: 'm', route: 'claude', escalate: 'stop' };
    });
    const rows: string[][] = [];
    const seen: AgentEvent[] = [];
    const events = (phase?: string) => (type: string, msg: string) => void rows.push([phase ?? '', type, msg]);
    await runIssue(request, policy, { ...ports, router, events, onAgentEvent: (e) => void seen.push(e) });
    expect(rows.filter((row) => row[1] === 'agent-event')).toEqual([['build', 'agent-event', JSON.stringify(event)]]);
    expect(seen).toEqual([event]);
  });
});
