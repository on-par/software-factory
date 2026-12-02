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
