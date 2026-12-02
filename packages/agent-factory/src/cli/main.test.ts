import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkRunEventStream } from '../contracts/run-events.js';
import { STUB_CHANGE_FILE } from '../harness/stub.js';
import { STUB_PR_URL } from '../runner/stub-github.js';
import { createTempDirs } from '../support/temp-dirs.js';
import { captureIo, makeFixtureRepo, sh } from '../test-support/workflow-fixtures.js';
import { BIN_NAME, main, packageVersion, USAGE, versionJson } from './main.js';

const temps = createTempDirs();
afterEach(() => temps.cleanup());

const io = captureIo;

describe(`${BIN_NAME} entry point`, () => {
  it('prints the version, and the contract versions with --json', async () => {
    const plain = io();
    expect(await main(['--version'], plain.deps)).toBe(0);
    expect(plain.out.join('')).toBe(`${packageVersion()}\n`);
    const json = io();
    expect(await main(['--version', '--json'], json.deps)).toBe(0);
    expect(JSON.parse(json.out.join(''))).toEqual({
      version: packageVersion(),
      contracts: { workflow: [1], events: [1] },
    });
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
    expect(sh(repoDir, 'show', `HEAD:${STUB_CHANGE_FILE}`)).toBe('- build');
    expect(() =>
      execFileSync('git', ['rev-parse', '--verify', 'refs/heads/factory/brief-add-a-greeting'], {
        cwd: remote,
        stdio: 'ignore',
      }),
    ).toThrow();
    expect(c.err.join('')).toMatch(/pr-open stub:\/\/pull-request\/1/);
  });
});
