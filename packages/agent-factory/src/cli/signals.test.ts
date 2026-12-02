import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import { createTempDirs } from '../support/temp-dirs.js';
import {
  FAKE_OAUTH_TOKEN,
  HANGING_WORKFLOW,
  processAlive,
  readPid,
  spawnBin,
  waitUntil,
  writeFakeClaude,
} from '../test-support/fake-agent.js';
import { makeFixtureRepo } from '../test-support/workflow-fixtures.js';

const temps = createTempDirs();
const leftovers: number[] = [];
afterEach(async () => {
  for (const pid of leftovers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  await temps.cleanup();
});

interface HungRun {
  repoDir: string;
  agentPid: number;
  run: ReturnType<typeof spawnBin>;
}

async function startHungRun(): Promise<HungRun> {
  const { repoDir } = makeFixtureRepo(temps);
  const tools = temps.makeSync('agent-factory-signal-');
  writeFakeClaude(tools);
  const workflow = join(tools, 'hang.yaml');
  const brief = join(tools, 'brief.md');
  const pidFile = join(tools, 'agent.pid');
  writeFileSync(workflow, HANGING_WORKFLOW);
  writeFileSync(brief, '# Hang\n\nHang in the build step.\n');
  const env: NodeJS.ProcessEnv = {
    PATH: `${tools}:${process.env.PATH ?? ''}`,
    HOME: tools,
    XDG_CONFIG_HOME: join(tools, 'xdg'),
    CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
    FAKE_HANG: '1',
    FAKE_AGENT_PID: pidFile,
  };
  const run = spawnBin(['workflow', 'run', '--brief', brief, '--workflow', workflow, '--events', '-'], repoDir, env);
  const started = await waitUntil(() => readPid(pidFile) !== undefined);
  expect(started, run.stderr()).toBe(true);
  const agentPid = readPid(pidFile) ?? 0;
  leftovers.push(agentPid);
  return { repoDir, agentPid, run };
}

describe('the agent-factory bin under SIGTERM and SIGINT', () => {
  it('kills the hanging agent, saves the checkpoint and ends the stream with one interrupted run.finished', async () => {
    const { repoDir, agentPid, run } = await startHungRun();
    expect(processAlive(agentPid)).toBe(true);
    run.child.kill('SIGTERM');
    const { code, signal } = await run.exited;
    expect({ code, signal }).toEqual({ code: 1, signal: null });
    expect(await waitUntil(() => !processAlive(agentPid), 5000)).toBe(true);

    const report = checkRunEventStream(run.stdout());
    expect(report.errors).toEqual([]);
    const finished = report.events.filter((e) => e.kind === 'run.finished');
    expect(finished).toHaveLength(1);
    expect(report.events.at(-1)).toMatchObject({
      kind: 'run.finished',
      data: { outcome: 'interrupted', kind: 'signal' },
    });
    expect(report.events.find((e) => e.kind === 'step.finished' && e.step === 'build')).toMatchObject({
      data: { ok: false, failure: { kind: 'signal' } },
    });
    const checkpoint = report.events.find((e) => e.kind === 'checkpoint' && e.data.reason === 'signal');
    expect(checkpoint).toMatchObject({ data: { afterStep: 'plan' } });
    expect(existsSync(join(repoDir, '.factory/run', report.events[0].run, 'state.json'))).toBe(true);
    expect(run.stderr()).toMatch(/interrupted: stopped by a signal/);
  });

  it('exits at once on a second signal and still kills the agent instead of taking the default action', async () => {
    const { agentPid, run } = await startHungRun();
    const sent = Date.now();
    run.child.kill('SIGTERM');
    run.child.kill('SIGINT');
    const { code, signal } = await run.exited;
    expect({ code, signal }).toEqual({ code: 1, signal: null });
    expect(Date.now() - sent).toBeLessThan(10_000);
    expect(await waitUntil(() => !processAlive(agentPid), 5000)).toBe(true);
    const finished = checkRunEventStream(run.stdout()).events.filter((e) => e.kind === 'run.finished');
    expect(finished.length).toBeLessThanOrEqual(1);
  });
});
