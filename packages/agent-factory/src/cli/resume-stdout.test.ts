import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkRunEventStream, type RunEvent } from '../contracts/run-events.js';
import type { CodingHarness, HarnessRequest, HarnessResult } from '../harness/types.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { captureIo, makeFixtureRepo } from '../test-support/workflow-fixtures.js';
import { cmdWorkflowRun, SIGNAL_GRACE_MS, signalBoundMs } from './workflow-run.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const twoAgentWorkflow = `schemaVersion: 1
id: two
name: Two
steps:
  - { id: first, label: First, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "FIRST" } }
  - { id: second, label: Second, kind: agent, agent: { harness: stub, model: m }, prompt: { text: "SECOND" } }
  - { id: checks, label: Checks, kind: checks, gates: [{ type: diff }] }
`;

function writing(request: HarnessRequest): Promise<HarnessResult> {
  writeFileSync(join(request.worktree, `${request.step}.txt`), 'built\n');
  return Promise.resolve({ output: 'done' });
}

function harness(run: (request: HarnessRequest) => Promise<HarnessResult>): () => CodingHarness {
  return () => ({ id: 'stub', run });
}

function setup(): { repoDir: string; flags: { brief: string; workflow: string; events: string } } {
  const { repoDir } = makeFixtureRepo(temps);
  const tools = temps.makeSync('agent-factory-stdout-');
  writeFileSync(join(tools, 'wf.yaml'), twoAgentWorkflow);
  writeFileSync(join(tools, 'brief.md'), '# Make it\n\nMake two files.\n');
  return { repoDir, flags: { brief: join(tools, 'brief.md'), workflow: join(tools, 'wf.yaml'), events: '-' } };
}

function expectGapless(stream: string): RunEvent[] {
  const report = checkRunEventStream(stream);
  expect(report.errors).toEqual([]);
  const seqs = report.events.map((e) => e.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  expect(new Set(seqs).size).toBe(seqs.length);
  return report.events;
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 25));
}

describe('--events - with a resume', () => {
  it('continues seq after a signal: the combined stdout stream is gapless and has no duplicates', async () => {
    const { repoDir, flags } = setup();
    const first = captureIo();
    let stop: (() => Promise<boolean>) | undefined;
    const stopped = await cmdWorkflowRun(flags, {
      ...first.deps,
      cwd: repoDir,
      harnessFor: harness(async (request) => {
        if (request.step === 'second') await stop?.();
        return writing(request);
      }),
      onSignal: (handler) => {
        stop = handler;
        return () => undefined;
      },
    });
    expect(stopped.outcome).toBe('interrupted');
    expect(first.err.join('')).toMatch(/interrupted: stopped by a signal/);

    const second = captureIo();
    let late: (() => Promise<boolean>) | undefined;
    const resumed = await cmdWorkflowRun(
      { resume: stopped.stateFile, events: '-' },
      {
        ...second.deps,
        cwd: repoDir,
        harnessFor: harness(writing),
        onSignal: (handler) => {
          late = handler;
          return () => undefined;
        },
      },
    );
    expect(resumed).toMatchObject({ outcome: 'completed', runId: stopped.runId });
    expect(await late?.()).toBe(false);
    const events = expectGapless(first.out.join('') + second.out.join(''));
    const finished = events.filter((e) => e.kind === 'run.finished');
    expect(finished.map((e) => e.kind === 'run.finished' && e.data.outcome)).toEqual(['interrupted', 'completed']);
    const restart = events.find((e) => e.kind === 'run.started' && e.seq > 1);
    expect(restart?.seq).toBe(finished[0].seq + 1);
    expect(restart).toMatchObject({ data: { resumedFrom: { step: 'first', seq: finished[0].seq } } });
  });

  it('continues seq after a hard kill past the last checkpoint: the combined stdout stream is gapless', async () => {
    const { repoDir, flags } = setup();
    const first = captureIo();
    void cmdWorkflowRun(flags, {
      ...first.deps,
      cwd: repoDir,
      harnessFor: harness((request) =>
        request.step === 'second' ? new Promise<HarnessResult>(() => undefined) : writing(request),
      ),
    });
    await waitFor(() => first.out.join('').includes('"step":"second"'));
    const killedOutput = first.out.join('');
    const runId = (JSON.parse(killedOutput.split('\n')[0]) as RunEvent).run;
    const stateFile = join(repoDir, '.factory/run', runId, 'state.json');
    expect(existsSync(stateFile)).toBe(true);

    const second = captureIo();
    const resumed = await cmdWorkflowRun(
      { resume: stateFile, events: '-' },
      { ...second.deps, cwd: repoDir, harnessFor: harness(writing) },
    );
    expect(resumed.outcome).toBe('completed');
    expectGapless(killedOutput + second.out.join(''));
    const log = readFileSync(join(repoDir, '.factory/run', runId, 'events.ndjson'), 'utf8');
    expect(log).toBe(killedOutput + second.out.join(''));
  });

  it('remembers a signal that arrives before the run is ready and stops right after run.started', async () => {
    const { repoDir, flags } = setup();
    const c = captureIo();
    const outcomes: boolean[] = [];
    let stop: (() => Promise<boolean>) | undefined;
    const result = await cmdWorkflowRun(flags, {
      ...c.deps,
      cwd: repoDir,
      harnessFor: harness(writing),
      onSignal: (handler) => {
        stop = handler;
        void handler().then((value) => outcomes.push(value));
        return () => undefined;
      },
    });
    expect(result.outcome).toBe('interrupted');
    expect(outcomes).toEqual([true]);
    const events = expectGapless(c.out.join(''));
    expect(events.find((e) => e.kind === 'checkpoint')).toMatchObject({
      data: { reason: 'signal', afterStep: 'start' },
    });
    expect(await stop?.()).toBe(true);
  });

  it('bounds the shutdown by 60 seconds or the deadline, whichever is sooner', () => {
    expect(signalBoundMs(undefined, 0)).toBe(SIGNAL_GRACE_MS);
    expect(signalBoundMs(10 * SIGNAL_GRACE_MS, 0)).toBe(SIGNAL_GRACE_MS);
    expect(signalBoundMs(5000, 0)).toBe(5000);
    expect(signalBoundMs(0, 5000)).toBe(1000);
  });
});
