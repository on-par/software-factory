import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import { ClaudeCliHarness } from '../harness/claude-cli.js';
import { CodexCliHarness } from '../harness/codex-cli.js';
import { CLAUDE_NO_CREDENTIAL, CODEX_NO_CREDENTIAL, type CredentialProbes } from '../harness/credentials.js';
import { createHarnessResolver } from '../harness/registry.js';
import { STUB_CHANGE_FILE } from '../harness/stub.js';
import { STUB_PR_URL } from '../runner/stub-github.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { captureIo, makeFixtureRepo, sh } from '../test-support/workflow-fixtures.js';
import { packageVersion } from '../support/version.js';
import { BIN_NAME, main, onTerminate, SIGNAL_EXIT_CODE, USAGE, versionJson } from './main.js';

const temps = createTempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  await temps.cleanup();
});

const NO_STORED_LOGIN: CredentialProbes = {
  platform: 'linux',
  home: () => '/nonexistent-home',
  exists: () => false,
  read: () => {
    throw new Error('no file');
  },
  succeeds: () => false,
  now: () => 0,
};

const io = captureIo;

describe(`${BIN_NAME} entry point`, () => {
  it('prints the version, and the contract versions with --json', async () => {
    const plain = io();
    expect(await main(['--version'], plain.deps)).toBe(0);
    expect(plain.out.join('')).toBe(`${packageVersion()}\n`);
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY']) vi.stubEnv(name, undefined);
    const json = io();
    const harnessFor = createHarnessResolver({
      overrides: {
        'claude-cli': new ClaudeCliHarness(NO_STORED_LOGIN),
        'codex-cli': new CodexCliHarness(NO_STORED_LOGIN),
      },
    });
    expect(await main(['--version', '--json'], { ...json.deps, harnessFor })).toBe(0);
    expect(JSON.parse(json.out.join(''))).toEqual({
      version: packageVersion(),
      contracts: { workflow: [1], events: [1] },
      harnesses: {
        'claude-cli': { ready: false, problem: CLAUDE_NO_CREDENTIAL },
        'codex-cli': { ready: false, problem: CODEX_NO_CREDENTIAL },
      },
    });
    const stubbed = io();
    expect(
      await main(['--version', '--json'], { ...stubbed.deps, harnessFor: createHarnessResolver({ stubAll: true }) }),
    ).toBe(0);
    expect(JSON.parse(stubbed.out.join(''))).not.toHaveProperty('harnesses.claude-cli');
    expect(versionJson('9.9.9')).toBe('{"version":"9.9.9","contracts":{"workflow":[1],"events":[1]}}');
  });

  it('prints usage for help and exits 2 for unknown commands and bad flags', async () => {
    const help = io();
    expect(await main([], help.deps)).toBe(0);
    expect(help.out.join('')).toBe(USAGE);
    const unknown = io();
    expect(await main(['deploy'], unknown.deps)).toBe(2);
    expect(unknown.err.join('')).toMatch(/unknown command: deploy/);
    const badFlag = io();
    expect(await main(['workflow', 'run', '--nope'], badFlag.deps)).toBe(2);
    const twoFiles = io();
    expect(await main(['workflow', 'validate', 'a.yaml', 'b.yaml'], twoFiles.deps)).toBe(2);
    expect(twoFiles.err.join('')).toMatch(/exactly one/);
    expect(await main(['workflow', 'frobnicate'], io().deps)).toBe(2);
  });

  it('validates both bundled workflows by name', async () => {
    for (const name of ['default', 'advisor']) {
      const c = io();
      expect(await main(['workflow', 'validate', name], c.deps)).toBe(0);
      expect(c.out.join('')).toMatch(
        new RegExp(`^valid: ${name} \\(schemaVersion 1, 4 steps\\)\\nsource: bundled:${name}`),
      );
      const bundled = io();
      expect(await main(['workflow', 'show', name], bundled.deps)).toBe(0);
      expect(JSON.parse(bundled.out.join(''))).toMatchObject({ source: `bundled:${name}` });
    }
  });

  it('runs the bundled default workflow on a fixture repo with --stub: valid events, no seq gaps, one run.finished', async () => {
    const { repoDir, remote } = makeFixtureRepo(temps, {
      'package.json': JSON.stringify({ name: 'fixture', private: true, scripts: { build: 'true', lint: 'true' } }),
    });
    writeFileSync(join(repoDir, '..', 'brief.md'), '# Add a greeting\n\nAdd a greeting to the readme.\n');
    const events = join(repoDir, '..', 'events.ndjson');
    const c = io(repoDir);
    const code = await main(['workflow', 'run', '--stub', '--brief', '../brief.md', '--events', events], c.deps);
    expect(code).toBe(0);
    const verified = io();
    expect(await main(['workflow', 'events', events], verified.deps)).toBe(0);
    const report = checkRunEventStream(readFileSync(events, 'utf8'));
    expect(report.errors).toEqual([]);
    expect(report.events.map((e) => e.seq)).toEqual(report.events.map((_, i) => i + 1));
    expect(report.events.filter((e) => e.kind === 'run.finished')).toHaveLength(1);
    expect(report.events.at(-1)).toMatchObject({
      kind: 'run.finished',
      data: { outcome: 'pr-open', pr: { number: 1, url: STUB_PR_URL }, totalUsd: 0 },
    });
    expect(sh(repoDir, 'show', `factory/brief-add-a-greeting:${STUB_CHANGE_FILE}`)).toBe('- build');
    expect(sh(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(() =>
      execFileSync('git', ['rev-parse', '--verify', 'refs/heads/factory/brief-add-a-greeting'], {
        cwd: remote,
        stdio: 'ignore',
      }),
    ).toThrow();
    expect(c.err.join('')).toMatch(/pr-open stub:\/\/pull-request\/1/);
  });
});

class FakeProcess extends EventEmitter {
  readonly exits: number[] = [];
  exit(code: number): void {
    this.exits.push(code);
  }
}

function deferred(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve: (value: boolean) => void = () => undefined;
  const promise = new Promise<boolean>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = (ms = 0): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe('onTerminate', () => {
  it('stops the run on the first signal and exits once the stop is done', async () => {
    const target = new FakeProcess();
    const stop = deferred();
    onTerminate(
      () => stop.promise,
      () => 60_000,
      target,
    );
    target.emit('SIGTERM');
    await tick();
    expect(target.exits).toEqual([]);
    stop.resolve(true);
    await tick();
    expect(target.exits).toEqual([SIGNAL_EXIT_CODE]);
  });

  it('exits at once on a repeat signal while the first stop is still running', async () => {
    const target = new FakeProcess();
    onTerminate(
      () => new Promise<boolean>(() => undefined),
      () => 60_000,
      target,
    );
    target.emit('SIGINT');
    target.emit('SIGTERM');
    await tick();
    expect(target.exits).toEqual([SIGNAL_EXIT_CODE]);
    expect(target.listenerCount('SIGINT')).toBe(1);
  });

  it('leaves the process to finish on its own when there was no run to stop', async () => {
    const target = new FakeProcess();
    onTerminate(
      () => Promise.resolve(false),
      () => 60_000,
      target,
    );
    target.emit('SIGTERM');
    await tick();
    expect(target.exits).toEqual([]);
  });

  it('exits when the stop fails or outlives its bound', async () => {
    const failing = new FakeProcess();
    onTerminate(
      () => Promise.reject(new Error('boom')),
      () => 60_000,
      failing,
    );
    failing.emit('SIGTERM');
    await tick();
    expect(failing.exits).toEqual([SIGNAL_EXIT_CODE]);
    const slow = new FakeProcess();
    onTerminate(
      () => new Promise<boolean>(() => undefined),
      () => 5,
      slow,
    );
    slow.emit('SIGTERM');
    await tick(50);
    expect(slow.exits).toEqual([SIGNAL_EXIT_CODE]);
  });

  it('removes its listeners when the run ends without a signal, and keeps them after one', () => {
    const quiet = new FakeProcess();
    onTerminate(
      () => Promise.resolve(true),
      () => 60_000,
      quiet,
    )();
    expect([quiet.listenerCount('SIGTERM'), quiet.listenerCount('SIGINT'), quiet.listenerCount('exit')]).toEqual([
      0, 0, 0,
    ]);
    const signalled = new FakeProcess();
    const remove = onTerminate(
      () => new Promise<boolean>(() => undefined),
      () => 60_000,
      signalled,
    );
    signalled.emit('SIGTERM');
    remove();
    expect([signalled.listenerCount('SIGTERM'), signalled.listenerCount('SIGINT')]).toEqual([1, 1]);
  });
});
