import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirs } from '../support/temp-dirs.js';
import {
  failure,
  FakeWorkflowGithub,
  inlineWorkflow,
  kinds,
  makeFixtureRepo,
  runFixture,
  ScriptedHarness,
  type ScriptedRole,
} from '../test-support/workflow-fixtures.js';
import { MIN_SUBAGENT_CLI_VERSION, NO_SAFE_MODE_NOTICE } from '../harness/claude-cli.js';
import { createHarnessResolver } from '../harness/registry.js';
import { FAKE_OAUTH_TOKEN, writeFakeClaude } from '../test-support/fake-agent.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const work = { issue: 9, title: 'Make it work', body: 'Make it work.' };

function twoStep(gates: string, extra = '', limits = ''): string {
  return `
schemaVersion: 1
id: t
name: T
${limits}
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD {{failures}}" } }
  - id: checks
    label: Checks
    kind: checks
    gates: ${gates}
    ${extra}
`;
}

async function run(yaml: string, script: ScriptedRole, more: Record<string, unknown> = {}) {
  const { repoDir } = makeFixtureRepo(temps);
  const harness = new ScriptedHarness(script);
  const result = await runFixture({
    bundle: inlineWorkflow(yaml),
    repoDir,
    work,
    harnessFor: createHarnessResolver({ overrides: { stub: harness } }),
    ...more,
  });
  return { ...result, harness, repoDir };
}

describe('runWorkflow failure paths', () => {
  it('stops after maxRounds rework rounds with rework-exhausted', async () => {
    const r = await run(
      twoStep('[{ type: command, name: never, run: "! test -f bad.txt" }]', 'onFail: { rework: build, maxRounds: 2 }'),
      (_req, n) => ({ files: { [`f${n}.txt`]: 'x', 'bad.txt': 'bad' } }),
    );
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'rework-exhausted', exitCode: 1 });
    expect(r.events.filter((e) => e.kind === 'rework').map((e) => (e.kind === 'rework' ? e.data.round : 0))).toEqual([
      1, 2,
    ]);
    expect(kinds(r.events).filter((k) => k === 'step.started:build')).toHaveLength(3);
    expect(r.harness.prompts[1]).toContain('never exited 1');
    expect(r.harness.prompts[1]).toContain('Command: sh -c ! test -f bad.txt');
    const summaries = r.events.flatMap((e) => (e.kind === 'gate.finished' ? [e.data.summary ?? ''] : []));
    expect(summaries.filter((text) => text.includes('test -f'))).toEqual([]);
    expect(r.harness.prompts[2]).toContain('<untrusted-checker-output>');
  });

  it('fails without rework when a gate fails and the step has no onFail', async () => {
    const r = await run(twoStep('[{ type: command, name: never, run: "! test -f a.txt" }]'), () => ({
      files: { 'a.txt': 'a' },
    }));
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'gate' });
  });

  it('reports blocked when a round-1 command gate also fails on the base commit', async () => {
    const r = await run(
      twoStep(
        '[{ type: command, name: broken, run: "test -f hello.txt && exit 1 || exit 1" }]',
        'onFail: { rework: build, maxRounds: 3 }',
      ),
      () => ({ files: { 'hello.txt': 'hi' } }),
    );
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'blocked', kind: 'base-red', exitCode: 1 });
    expect(r.events.find((e) => e.kind === 'gate.finished')).toMatchObject({ data: { verdict: 'blocked' } });
    expect(r.events.some((e) => e.kind === 'rework')).toBe(false);
  });

  it('reworks a gate that passes on the base commit instead of blocking', async () => {
    const r = await run(
      twoStep(
        '[{ type: command, name: not-broken, run: "! grep -q broken hello.txt" }]',
        'onFail: { rework: build, maxRounds: 1 }',
      ),
      (_req, n) => ({ files: { 'hello.txt': n === 1 ? 'broken' : 'fixed' } }),
    );
    expect(r.result.outcome).toBe('completed');
    expect(r.events.filter((e) => e.kind === 'rework')).toHaveLength(1);
  });

  it('fails the diff gate when the build changes nothing, then fails no-diff at ship', async () => {
    const diff = await run(twoStep('[{ type: diff }]', 'onFail: { rework: build, maxRounds: 1 }'), () => ({}));
    expect(diff.result).toMatchObject({ outcome: 'failed', kind: 'rework-exhausted' });
    const ship = await run(
      `
schemaVersion: 1
id: s
name: S
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: ship, label: Ship, kind: ship }
`,
      () => ({}),
      { github: new FakeWorkflowGithub() },
    );
    expect(ship.errors).toEqual([]);
    expect(ship.result).toMatchObject({ outcome: 'failed', kind: 'no-diff' });
  });

  it('fails ship without GitHub access', async () => {
    const r = await run(
      `
schemaVersion: 1
id: s
name: S
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: ship, label: Ship, kind: ship }
`,
      () => ({ files: { 'a.txt': 'a' } }),
    );
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'ship' });
    expect(r.result.reason).toMatch(/GH_TOKEN/);
  });

  it('maps a provider failure to step.finished failure and ends failed', async () => {
    const resetAt = '2026-12-02T00:00:00.000Z';
    const r = await run(twoStep('[{ type: diff }]'), () => ({ fail: failure('usage_cap', resetAt) }));
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'provider' });
    expect(r.events.find((e) => e.kind === 'step.finished')).toMatchObject({
      data: { ok: false, failure: { kind: 'usage_cap', resetAt } },
    });
  });

  it('fails a step whose harness cannot be resolved', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const r = await runFixture({
      bundle: inlineWorkflow(twoStep('[{ type: diff }]')),
      repoDir,
      work,
      harnessFor: () => {
        throw new Error('unknown harness stub');
      },
    });
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'provider' });
    expect(r.result.reason).toMatch(/unknown harness stub/);
  });

  it('stops with failed budget once spend reaches maxUsd', async () => {
    const r = await run(twoStep('[{ type: diff }]', '', 'limits: { maxUsd: 1 }'), () => ({
      files: { 'a.txt': 'a' },
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 2 },
    }));
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'budget' });
    expect(kinds(r.events)).not.toContain('step.started:checks');
  });

  it('stops with failed timeout when the deadline has passed', async () => {
    const r = await run(twoStep('[{ type: diff }]'), () => ({}), { deadlineMs: Date.now() - 1 });
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'timeout' });
    expect(r.events.map((e) => e.kind)).toEqual(['run.started', 'run.finished']);
  });

  it('ends blocked when the agent escalates', async () => {
    const r = await run(twoStep('[{ type: diff }]'), () => ({ output: 'ESCALATE: which database?' }));
    expect(r.result).toMatchObject({ outcome: 'blocked' });
    expect(r.result.reason).toContain('which database?');
  });
});

describe('review gates', () => {
  const review = (extra = '') =>
    twoStep(
      `[{ type: command, name: ok, run: "exit 0" }, { type: review, name: review, agent: { harness: stub, model: m }, prompt: { text: "REVIEW gate on {{branch}}" } }]`,
      extra,
    );

  it('reworks on a FAIL verdict and passes on the next PASS', async () => {
    const r = await run(review('onFail: { rework: build, maxRounds: 2 }'), (req, n) =>
      req.prompt.startsWith('REVIEW')
        ? { output: n === 2 ? 'Missing test in a.ts:3\nVERDICT: FAIL' : 'fine\nVERDICT: PASS' }
        : { files: { [`f${n}.txt`]: 'x' } },
    );
    expect(r.result.outcome).toBe('completed');
    expect(r.harness.prompts.find((p) => p.includes('Failures from the previous round'))).toContain(
      'Missing test in a.ts:3',
    );
    expect(r.events.filter((e) => e.kind === 'agent' && e.data.role === 'review')).toHaveLength(2);
  });

  it('fails a review without a verdict and skips the review after an earlier gate fails', async () => {
    const r = await run(review(), (req) =>
      req.prompt.startsWith('REVIEW') ? { output: 'no verdict here' } : { files: { 'a.txt': 'a' } },
    );
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'gate' });
    const skipped = await run(
      twoStep(
        `[{ type: command, name: bad, run: "! test -f a.txt" }, { type: review, name: review, agent: { harness: stub, model: m }, prompt: { text: "REVIEW" } }]`,
      ),
      () => ({ files: { 'a.txt': 'a' } }),
    );
    expect(skipped.events.find((e) => e.kind === 'gate.finished' && e.data.gate === 'review')).toMatchObject({
      data: { type: 'review', verdict: 'skipped', durationMs: 0 },
    });
    expect(kinds(skipped.events).filter((k) => k === 'gate.started:checks')).toHaveLength(
      kinds(skipped.events).filter((k) => k === 'gate.finished:checks').length,
    );
  });

  it('ends failed provider when the review agent fails', async () => {
    const r = await run(review(), (req) =>
      req.prompt.startsWith('REVIEW') ? { fail: failure('rate_limit') } : { files: { 'a.txt': 'a' } },
    );
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'provider' });
    expect(r.events.find((e) => e.kind === 'gate.finished' && e.data.gate === 'review')).toMatchObject({
      data: { verdict: 'fail' },
    });
  });
});

describe('a sub-agent step on the claude-cli harness', () => {
  const subagentFlow = `
schemaVersion: 1
id: sub
name: Sub
steps:
  - id: build
    label: Build
    kind: agent
    agent:
      harness: claude-cli
      model: claude-sonnet-5-5
      subagents: [{ name: reader, description: Reads code, prompt: Read only., readOnly: true }]
    prompt: { text: "BUILD" }
`;

  async function runWithCli(version: string) {
    const { repoDir } = makeFixtureRepo(temps);
    const tools = temps.makeSync('agent-factory-subagent-');
    writeFakeClaude(tools, version);
    return runFixture({
      bundle: inlineWorkflow(subagentFlow),
      repoDir,
      work,
      harnessFor: createHarnessResolver(),
      env: { PATH: `${tools}:${process.env.PATH ?? ''}`, CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN },
    });
  }

  it('warns in the event stream that the step runs without safe mode', async () => {
    const r = await runWithCli(MIN_SUBAGENT_CLI_VERSION);
    expect(r.errors).toEqual([]);
    expect(r.result.outcome).toBe('completed');
    const warn = r.events.find((e) => e.kind === 'log' && e.data.level === 'warn');
    expect(warn).toMatchObject({ step: 'build', data: { message: NO_SAFE_MODE_NOTICE } });
    expect(kinds(r.events).indexOf('log:build')).toBeLessThan(kinds(r.events).indexOf('agent:build'));
  });

  it('fails the step with kind cli-version when the agent CLI is older than the pinned minimum', async () => {
    const r = await runWithCli('2.1.300');
    expect(r.errors).toEqual([]);
    expect(r.result).toMatchObject({ outcome: 'failed', kind: 'provider' });
    expect(r.events.find((e) => e.kind === 'step.finished')).toMatchObject({
      data: { ok: false, failure: { kind: 'cli-version', message: expect.stringMatching(/2\.1\.300 is older/) } },
    });
    expect(kinds(r.events)).not.toContain('agent:build');
  });
});
