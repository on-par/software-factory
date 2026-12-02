import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import { createHarnessResolver } from '../harness/registry.js';
import { createTempDirs } from '../support/temp-dirs.js';
import {
  bundledWorkflow,
  byRole,
  FakeWorkflowGithub,
  inlineWorkflow,
  makeFixtureRepo,
  ScriptedHarness,
  sh,
} from '../test-support/workflow-fixtures.js';
import { loadCheckpoint } from './checkpoint.js';
import { fileEventSink, lastSeqInFile } from './events.js';
import { runWorkflow } from './runner.js';
import type { RunEvent } from '../contracts/run-events.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const work = { issue: 11, title: 'Resume me', body: 'Resume after a stop.' };

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
}

describe('checkpoint and resume', () => {
  it('stops on a signal after the plan checkpoint, then resumes the build and continues seq', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const eventsPath = join(repoDir, '.factory/run/events.ndjson');
    let interrupt: (() => Promise<boolean>) | undefined;
    const first = new ScriptedHarness(
      byRole({
        build: () => ({
          files: { 'partial.txt': 'half done' },
          before: async () => {
            await interrupt?.();
          },
        }),
      }),
    );
    const stopped = await runWorkflow({
      bundle: bundledWorkflow('default'),
      repoDir,
      work,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({ overrides: { 'claude-cli': first } }),
      github: new FakeWorkflowGithub(),
      onReady: (handle) => {
        interrupt = handle.interrupt;
      },
    });
    expect(stopped).toMatchObject({ outcome: 'interrupted', kind: 'signal', exitCode: 1 });
    const state = loadCheckpoint(stopped.stateFile);
    expect(state).toMatchObject({ afterStep: 'plan', nextStep: 1 });
    expect(sh(repoDir, 'cat-file', '-t', state.wip.sha)).toBe('commit');
    expect(sh(repoDir, 'rev-parse', state.wip.ref)).toBe(state.wip.sha);
    const stopSeq = lastSeqInFile(eventsPath);

    const second = new ScriptedHarness(byRole({}));
    const resumed = await runWorkflow({
      bundle: bundledWorkflow('default'),
      repoDir,
      resume: state,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({ overrides: { 'claude-cli': second } }),
      github: new FakeWorkflowGithub(),
    });
    expect(resumed).toMatchObject({ outcome: 'pr-open', exitCode: 0, runId: stopped.runId });
    expect(second.prompts.some((p) => p.includes('PLAN step'))).toBe(false);
    expect(existsSync(join(repoDir, 'partial.txt'))).toBe(false);

    const report = checkRunEventStream(readFileSync(eventsPath, 'utf8'));
    expect(report.errors).toEqual([]);
    const restart = report.events.find((e) => e.kind === 'run.started' && e.seq > 1);
    expect(restart).toMatchObject({ seq: stopSeq + 1, data: { resumedFrom: { step: 'plan' } } });
    expect(
      report.events.filter((e) => e.kind === 'run.finished').map((e) => e.kind === 'run.finished' && e.data.outcome),
    ).toEqual(['interrupted', 'pr-open']);
  });

  it('resumes after a hard kill that left events past the last checkpoint', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const eventsPath = join(repoDir, '.factory/run/killed.ndjson');
    const bundle = inlineWorkflow(`
schemaVersion: 1
id: k
name: K
steps:
  - { id: plan, label: Plan, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "PLAN step {{specPath}}" } }
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`);
    const hanging = new ScriptedHarness((req) => (req.prompt.startsWith('PLAN') ? { spec: '# spec' } : { hang: true }));
    void runWorkflow({
      bundle,
      repoDir,
      work,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({ overrides: { stub: hanging } }),
      runId: 'wf-killed',
    });
    const stateFile = join(repoDir, '.factory/run/wf-killed/state.json');
    await waitFor(() => existsSync(eventsPath) && readFileSync(eventsPath, 'utf8').includes('"step":"build"'));
    const state = loadCheckpoint(stateFile);
    expect(state.afterStep).toBe('plan');
    const killedAt = lastSeqInFile(eventsPath);
    expect(killedAt).toBeGreaterThan(state.seq);

    const done = await runWorkflow({
      bundle,
      repoDir,
      resume: state,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({
        overrides: { stub: new ScriptedHarness(() => ({ files: { 'b.txt': 'b' } })) },
      }),
    });
    expect(done.outcome).toBe('completed');
    const report = checkRunEventStream(readFileSync(eventsPath, 'utf8'));
    expect(report.errors).toEqual([]);
    expect(report.events.find((e) => e.kind === 'run.started' && e.seq > 1)?.seq).toBe(killedAt + 1);
  });

  it('refuses to resume with a changed workflow and rejects an unreadable or invalid checkpoint', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const stateFile = join(repoDir, '.factory/run/x/state.json');
    const bundle = inlineWorkflow(`
schemaVersion: 1
id: one
name: One
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
`);
    const result = await runWorkflow({
      bundle,
      repoDir,
      work,
      sink: () => undefined,
      stateDir: join(repoDir, '.factory/run/x'),
      harnessFor: createHarnessResolver({ overrides: { stub: new ScriptedHarness(() => ({})) } }),
    });
    expect(result.outcome).toBe('completed');
    const state = loadCheckpoint(stateFile);
    await expect(
      runWorkflow({
        bundle: bundledWorkflow('default'),
        repoDir,
        resume: state,
        sink: () => undefined,
        harnessFor: createHarnessResolver(),
      }),
    ).rejects.toThrow(/workflow changed since the checkpoint/);
    await expect(
      runWorkflow({
        bundle,
        repoDir,
        resume: state,
        sink: () => undefined,
        harnessFor: createHarnessResolver(),
      }),
    ).rejects.toThrow(/already finished every step/);
    expect(() => loadCheckpoint(join(repoDir, 'missing.json'))).toThrow(/cannot read checkpoint/);
    for (const patch of [
      { branch: '--upload-pack=touch pwned' },
      { headSha: '--orphan' },
      { baseBranch: '-b' },
      { runId: '../../x' },
      { specPath: '../../etc/passwd' },
      { wip: { ref: 'refs/heads/main', sha: state.wip.sha } },
    ]) {
      writeFileSync(join(repoDir, 'tampered.json'), JSON.stringify({ ...state, ...patch }));
      expect(() => loadCheckpoint(join(repoDir, 'tampered.json'))).toThrow(/is invalid/);
    }
    writeFileSync(join(repoDir, 'bad.json'), '{"version":2}');
    expect(() => loadCheckpoint(join(repoDir, 'bad.json'))).toThrow(/is invalid/);
    appendFileSync(join(repoDir, 'junk.ndjson'), 'not json\n{"seq":4}\n\n{"seq":2}\n');
    expect(lastSeqInFile(join(repoDir, 'junk.ndjson'))).toBe(4);
  });
});

describe('a signal during a failing command gate', () => {
  it('skips the red-base check and ends interrupted with the gate step closed', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const bundle = inlineWorkflow(`
schemaVersion: 1
id: g
name: G
steps:
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: command, name: tests, run: "exit 1" }] }
`);
    let interrupt: (() => Promise<boolean>) | undefined;
    const commands: string[] = [];
    let lines = '';
    const result = await runWorkflow({
      bundle,
      repoDir,
      work,
      sink: (line) => {
        lines += line;
      },
      harnessFor: createHarnessResolver({
        overrides: { stub: new ScriptedHarness(() => ({ files: { 'b.txt': 'b' } })) },
      }),
      runCommand: async (argv, options) => {
        commands.push(`${options.cwd === repoDir ? 'head' : 'base'}:${argv.join(' ')}`);
        await interrupt?.();
        return { exitCode: 1, output: 'failed', timedOut: false };
      },
      onReady: (handle) => {
        interrupt = handle.interrupt;
      },
    });
    expect(result).toMatchObject({ outcome: 'interrupted', kind: 'signal' });
    expect(commands).toEqual(['head:sh -c exit 1']);
    const report = checkRunEventStream(lines);
    expect(report.errors).toEqual([]);
    expect(report.events.find((e) => e.kind === 'step.finished' && e.step === 'checks')).toMatchObject({
      data: { ok: false, failure: { kind: 'signal' } },
    });
    expect(sh(repoDir, 'worktree', 'list').split('\n')).toHaveLength(1);
  });
});

const limitedWorkflow = `
schemaVersion: 1
id: limited
name: Limited
limits: { maxMinutes: 1 }
steps:
  - { id: plan, label: Plan, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "PLAN step {{specPath}}" } }
  - { id: build, label: Build, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "BUILD" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`;

const TEN_HOURS_MS = 10 * 60 * 60_000;

async function interruptedLimitedRun(activeBeforeStopMs: number) {
  const { repoDir } = makeFixtureRepo(temps);
  const eventsPath = join(repoDir, '.factory/run/limited.ndjson');
  const clock = { now: 1_800_000_000_000 };
  let interrupt: (() => Promise<boolean>) | undefined;
  const harness = new ScriptedHarness((req) =>
    req.prompt.startsWith('PLAN')
      ? { spec: '# spec' }
      : {
          before: async () => {
            clock.now += activeBeforeStopMs;
            await interrupt?.();
          },
        },
  );
  const stopped = await runWorkflow({
    bundle: inlineWorkflow(limitedWorkflow),
    repoDir,
    work,
    sink: fileEventSink(eventsPath),
    eventsPath,
    harnessFor: createHarnessResolver({ overrides: { stub: harness } }),
    now: () => clock.now,
    onReady: (handle) => {
      interrupt = handle.interrupt;
    },
  });
  return { repoDir, eventsPath, clock, stopped };
}

function resumedEvents(eventsPath: string, afterSeq: number): RunEvent[] {
  const report = checkRunEventStream(readFileSync(eventsPath, 'utf8'));
  expect(report.errors).toEqual([]);
  return report.events.filter((e) => e.seq > afterSeq);
}

describe('maxMinutes across a resume', () => {
  it('continues a resumed run when the clock jumped past maxMinutes while the run was parked', async () => {
    const { repoDir, eventsPath, clock, stopped } = await interruptedLimitedRun(10_000);
    expect(stopped.outcome).toBe('interrupted');
    const state = loadCheckpoint(stopped.stateFile);
    expect(state.activeMs).toBe(10_000);
    const stopSeq = lastSeqInFile(eventsPath);
    clock.now += TEN_HOURS_MS;
    const resumed = await runWorkflow({
      bundle: inlineWorkflow(limitedWorkflow),
      repoDir,
      resume: state,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({
        overrides: { stub: new ScriptedHarness(() => ({ files: { 'built.txt': 'built' } })) },
      }),
      now: () => clock.now,
    });
    expect(resumed).toMatchObject({ outcome: 'completed', exitCode: 0 });
    const events = resumedEvents(eventsPath, stopSeq);
    expect(events.map((e) => (e.step ? `${e.kind}:${e.step}` : e.kind))).toEqual([
      'run.started',
      'step.started:build',
      'agent:build',
      'step.finished:build',
      'checkpoint',
      'step.started:checks',
      'gate.started:checks',
      'gate.finished:checks',
      'step.finished:checks',
      'checkpoint',
      'run.finished',
    ]);
    expect(events.at(-1)).toMatchObject({ data: { outcome: 'completed', durationMs: 10_000 } });
    expect(loadCheckpoint(stopped.stateFile).activeMs).toBe(10_000);
  });

  it('still times out when active time before and after the resume adds up past maxMinutes', async () => {
    const { repoDir, eventsPath, clock, stopped } = await interruptedLimitedRun(40_000);
    const state = loadCheckpoint(stopped.stateFile);
    expect(state.activeMs).toBe(40_000);
    const stopSeq = lastSeqInFile(eventsPath);
    clock.now += TEN_HOURS_MS;
    const slowBuild = new ScriptedHarness(() => ({
      files: { 'built.txt': 'built' },
      before: () => {
        clock.now += 30_000;
      },
    }));
    const resumed = await runWorkflow({
      bundle: inlineWorkflow(limitedWorkflow),
      repoDir,
      resume: state,
      sink: fileEventSink(eventsPath),
      eventsPath,
      harnessFor: createHarnessResolver({ overrides: { stub: slowBuild } }),
      now: () => clock.now,
    });
    expect(resumed).toMatchObject({ outcome: 'failed', kind: 'timeout', exitCode: 1 });
    const events = resumedEvents(eventsPath, stopSeq);
    expect(events.some((e) => e.kind === 'step.started' && e.step === 'checks')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      kind: 'run.finished',
      data: { outcome: 'failed', kind: 'timeout', durationMs: 70_000 },
    });
  });
});

describe('checkpoint edge cases', () => {
  it('writes a resumable checkpoint for a base branch with characters beyond letters, digits and dashes', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    sh(repoDir, 'checkout', '-q', '-b', 'release+1/\u00fcber#2');
    const result = await runWorkflow({
      bundle: inlineWorkflow(limitedWorkflow),
      repoDir,
      work,
      sink: () => undefined,
      harnessFor: createHarnessResolver({
        overrides: { stub: new ScriptedHarness(() => ({ spec: '# s', files: { 'a.txt': 'a' } })) },
      }),
    });
    expect(result.outcome).toBe('completed');
    expect(loadCheckpoint(result.stateFile).baseBranch).toBe('release+1/\u00fcber#2');
  });

  it('emits a warn log before run.finished when the signal checkpoint cannot be saved', async () => {
    const { repoDir } = makeFixtureRepo(temps);
    const blocker = join(temps.makeSync('agent-factory-blocker-'), 'not-a-dir');
    writeFileSync(blocker, 'x');
    let interrupt: (() => Promise<boolean>) | undefined;
    let lines = '';
    const result = await runWorkflow({
      bundle: inlineWorkflow(limitedWorkflow),
      repoDir,
      work,
      stateDir: blocker,
      sink: (line) => {
        lines += line;
      },
      harnessFor: createHarnessResolver({
        overrides: {
          stub: new ScriptedHarness(() => ({
            before: async () => {
              await interrupt?.();
            },
          })),
        },
      }),
      onReady: (handle) => {
        interrupt = handle.interrupt;
      },
    });
    expect(result.outcome).toBe('interrupted');
    const report = checkRunEventStream(lines);
    expect(report.errors).toEqual([]);
    const tail = report.events.slice(-2);
    expect(tail[0]).toMatchObject({
      kind: 'log',
      data: { level: 'warn', message: expect.stringMatching(/^could not save the signal checkpoint \([A-Z]+\)$/) },
    });
    expect(lines).not.toContain(blocker);
    expect(tail[1]).toMatchObject({ kind: 'run.finished', data: { outcome: 'interrupted' } });
  });
});
