import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTempDirs } from '../harness/temp-dir.js';

import {
  getConstitutionsDir,
  getFactoryPaths,
  loadFactoryConfig,
  loadFactoryConfigForRepo,
  loadModelsConfig,
  loadRoutesConfig,
  resolveAutoFailover,
  resolveBranchPrefix,
  resolveDefectWindowDays,
  resolveEnvironmentPorts,
  resolveEnvironmentProxy,
  resolveExperimental,
  resolveFilingPolicy,
  resolveIngestConfig,
  resolveLocalOnly,
  resolveMergePolicy,
  resolvePrClassifierPolicy,
  resolveBuildPublish,
  resolveSizeGateMode,
  aliasDeprecatedSizeGateMode,
  isExplicitStackMode,
  resolveSizeGateMaxSlices,
  parseMaxSlices,
  parseSizeGateMode,
  resolveDesignRegressionBlock,
  resolvePlanApproval,
  resolveProcessGroupGraceMs,
  resolveSkipCI,
  resolveTimeouts,
  factoryRuntimeConfigIssues,
} from './index.js';

const tmp = createTempDirs();
let dir: string;
beforeEach(async () => {
  dir = await tmp.make('factory-config-');
});
afterEach(() => tmp.cleanup());

async function writeJson(value: unknown, name = 'config.json'): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const shipped = loadFactoryConfig();
type Config = typeof shipped;

function captureWarnings() {
  const lines: string[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => void lines.push(args.join(' ')));
  return { lines, warn };
}

function baseModelDef(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'anthropic',
    tier: 'boss',
    costPerMtokInput: 0,
    costPerMtokOutput: 0,
    contextWindow: 1000,
    capabilities: [],
    envKey: null,
    ...overrides,
  };
}

function validDecl(overrides: Record<string, unknown> = {}) {
  return { command: 'my-agent', prompt: 'stdin', output: 'stdout', agentic: true, usage: 'none', ...overrides };
}

function writeModelsConfig(harness?: string, harnesses?: Record<string, unknown>, failover?: Record<string, unknown>) {
  return writeJson(
    {
      version: 1,
      models: { 'some-model': baseModelDef(harness !== undefined ? { harness } : {}) },
      tiers: { boss: ['some-model'] },
      failover: { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0, ...failover },
      routingRules: {},
      ...(harnesses !== undefined ? { harnesses } : {}),
    },
    'models.json',
  );
}

describe('loadModelsConfig', () => {
  it.each<[string, string | undefined, Record<string, unknown> | undefined]>([
    ['a known harness id', 'claude-cli', undefined],
    ['harness opencode', 'opencode', undefined],
    ['no harness', undefined, undefined],
    [
      'a full harness declaration',
      'my-agent',
      {
        'my-agent': validDecl({
          output: 'file:{outFile}',
          usage: 'jsonl',
          errorPatterns: ['rate limit'],
          probe: 'my-agent --version',
        }),
      },
    ],
    [
      'the record form of errorPatterns',
      undefined,
      { 'my-agent': validDecl({ errorPatterns: { rate_limit: '429|rate limit' } }) },
    ],
  ])('parses a model declaring %s', async (_name, harness, harnesses) => {
    expect(() => loadModelsConfig()).not.toThrow();
    const path = await writeModelsConfig(harness, harnesses);
    expect(() => loadModelsConfig(path)).not.toThrow();
  });

  it('accepts a model whose harness is declared under harnesses', async () => {
    const path = await writeModelsConfig('my-agent', { 'my-agent': validDecl() });
    expect(loadModelsConfig(path).harnesses?.['my-agent']?.command).toBe('my-agent');
  });

  it.each<[string, string | undefined, Record<string, unknown> | undefined, RegExp[]]>([
    ['an unknown harness id', 'not-a-harness', undefined, [/some-model.*not-a-harness/s]],
    [
      'an undeclared harness id, listing built-in and declared ids',
      'other-agent',
      { 'my-agent': validDecl() },
      [/other-agent/, /claude-cli/, /my-agent/],
    ],
    ['a bad command', undefined, { 'my-agent': validDecl({ command: undefined }) }, [/command/, /my-agent/]],
    ['a bad prompt', undefined, { 'my-agent': validDecl({ prompt: 'pipe' }) }, [/prompt/, /my-agent/]],
    ['a bad output', undefined, { 'my-agent': validDecl({ output: 'xml' }) }, [/output/, /my-agent/]],
    ['a redeclared built-in harness id', undefined, { 'claude-cli': validDecl() }, [/claude-cli.*built in/s]],
    ['an unknown declaration key', undefined, { 'my-agent': validDecl({ foo: 1 }) }, [/./]],
    [
      'an invalid errorPatterns regex',
      undefined,
      { 'my-agent': validDecl({ errorPatterns: ['('] }) },
      [/errorPatterns/],
    ],
    [
      'an errorPatterns record with an unknown reason',
      undefined,
      { 'my-agent': validDecl({ errorPatterns: { banana: 'x' } }) },
      [/errorPatterns/],
    ],
    [
      'an errorPatterns record with an invalid regex',
      undefined,
      { 'my-agent': validDecl({ errorPatterns: { rate_limit: '(' } }) },
      [/errorPatterns/],
    ],
  ])('rejects %s', async (_name, harness, harnesses, patterns) => {
    const path = await writeModelsConfig(harness, harnesses);
    for (const re of patterns) expect(() => loadModelsConfig(path)).toThrow(re);
  });

  it('ships harnesses {} and a tier map that references only real models', () => {
    const config = loadModelsConfig();
    expect(config.harnesses).toEqual({});
    for (const modelId of Object.values(config.tiers).flat()) expect(config.models[modelId]).toBeDefined();
  });

  it('routes to only real, non-experimental models by default', () => {
    const nonExperimental = Object.entries(loadModelsConfig().models)
      .filter(([, def]) => !def.experimental)
      .map(([id]) => id)
      .sort();
    expect(nonExperimental).toEqual(
      [
        'claude-fable-5',
        'claude-haiku-5-5',
        'claude-opus-4-8',
        'claude-opus-5',
        'claude-opus-5-5',
        'claude-sonnet-5',
        'claude-sonnet-5-5',
        'gemma4:12b',
        'gpt-5.1-codex',
        'gpt-5.6-luna-high',
        'gpt-5.6-sol',
        'gpt-5.6-terra-high',
        'gpt-5.6-terra-medium',
        'gpt-6-astra',
        'qwen2.5-coder:14b',
        'qwen3.5:9b',
        'qwen3:8b',
      ].sort(),
    );
  });

  it('quarantines the codex-ollama command-agent spike as an experiment (#172)', () => {
    expect(loadModelsConfig().models['codex-ollama-qwen3.5:9b']).toMatchObject({
      experimental: true,
      harness: 'ollama-agentic',
      codex: true,
    });
    expect(loadModelsConfig().models['codex-ollama-qwen3.5:9b']?.codexFlag).toBeUndefined();
  });

  it('pins -m explicitly and uniquely on every non-experimental codex-cli model (#415, #529)', () => {
    const config = loadModelsConfig();
    const codexCliModels = Object.entries(config.models).filter(
      ([, def]) => def.harness === 'codex-cli' && !def.experimental,
    );
    expect(codexCliModels.length).toBeGreaterThanOrEqual(2);
    for (const [id, def] of codexCliModels) {
      const flagModel = def.codexFlag?.match(/(?:^|\s)-m (\S+)/)?.[1];
      expect(flagModel, `${id}: codexFlag must pin -m`).toBeDefined();
      expect(id === flagModel || id.startsWith(`${flagModel}-`), `${id}: -m ${flagModel} mismatch`).toBe(true);
    }
    const flags = codexCliModels.map(([, def]) => def.codexFlag);
    expect(new Set(flags).size).toBe(flags.length);
    expect(config.models['gpt-5.1-codex']?.codexFlag).toBe('-m gpt-5.1-codex -c model_reasoning_effort=high');
    expect(config.models['gpt-5.6-terra-high']?.codexFlag).toBe('-m gpt-5.6-terra -c model_reasoning_effort=high');
    expect(config.models['gpt-5.6-terra-medium']?.codexFlag).toBe('-m gpt-5.6-terra -c model_reasoning_effort=medium');
  });

  it('orders tiers so Terra profiles sit ahead of the generic GPT failover chain without disturbing Claude defaults (#529)', () => {
    const config = loadModelsConfig();
    expect(config.tiers.boss[0]).toBe('claude-opus-5');
    expect(config.tiers.boss).toContain('gpt-5.6-terra-high');
    const workerIdx = (id: string) => config.tiers.worker.indexOf(id);
    expect(workerIdx('gpt-5.6-terra-medium')).toBeGreaterThanOrEqual(0);
    expect(workerIdx('gpt-5.6-terra-medium')).toBeLessThan(workerIdx('gpt-5.6-sol'));
    expect(workerIdx('gpt-5.6-sol')).toBeLessThan(workerIdx('gpt-5.1-codex'));
  });
});

describe('failover config (#3228)', () => {
  let capture: ReturnType<typeof captureWarnings>;
  beforeEach(() => {
    capture = captureWarnings();
  });
  afterEach(() => capture.warn.mockRestore());

  const loadWithFailover = async (failover: Record<string, unknown>) =>
    loadModelsConfig(await writeModelsConfig(undefined, undefined, failover));

  it.each(['bogus', 'other'])('rejects the %s trigger naming the entry', async (entry) => {
    await expect(loadWithFailover({ triggers: [entry] })).rejects.toThrow(
      new RegExp(`'${entry}'.*triggers|triggers.*'${entry}'`, 's'),
    );
  });

  it('rejects a legacy reason name with the kind it maps to', async () => {
    await expect(loadWithFailover({ triggers: ['timeout'] })).rejects.toThrow(/use 'unavailable'/);
  });

  it('loads a usage_cap trigger with exactly one warning', async () => {
    const config = await loadWithFailover({ triggers: ['usage_cap', 'rate_limit'] });
    expect(config.failover.triggers).toEqual(['usage_cap', 'rate_limit']);
    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).toContain('usage_cap');
  });

  it('strips escalateAfterTierExhausted and warns once', async () => {
    const config = await loadWithFailover({ triggers: ['rate_limit'], escalateAfterTierExhausted: true });
    expect(config.failover).not.toHaveProperty('escalateAfterTierExhausted');
    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).toContain('escalateAfterTierExhausted');
  });

  it('packaged defaults load without warnings and use kind triggers', () => {
    expect(loadModelsConfig().failover.triggers).toEqual(['rate_limit', 'unavailable', 'auth']);
    expect(capture.lines).toEqual([]);
  });
});

const MINIMAL = {
  version: 1,
  paths: {
    constitutions: 'constitutions/',
    checkers: 'lib/checkers/',
    plans: '.factory/plans/',
    logs: '.factory/logs/',
    events: '.factory/events.ndjson',
  },
  timeouts: { plan_seconds: 1800, build_seconds: 7200, check_seconds: 1800, merge_poll_seconds: 120 },
  merge: { auto: false, comment: '' },
  worktree: { prefix: 'ship-it/', parent: '../', comment: '' },
  byok: { enabled: false, comment: '' },
  notifications: {},
  cost_tracking: { enabled: true, log_file: '.factory/costs.jsonl', comment: '' },
};
const loadMinimal = async (extra: Record<string, unknown> = {}) =>
  loadFactoryConfig(await writeJson({ ...MINIMAL, ...extra }, 'factory.json'));

const defaultFilingPolicy = {
  enabled: true,
  excludeReasons: ['rate_limit', 'usage_cap', 'timeout', 'verify_failed'],
  repeatThreshold: 3,
  maxPerRun: 5,
  maxPerDay: 20,
  selfFixLabel: 'no-auto-merge',
  bugLabels: ['bug'],
  sensitivePaths: ['packages/core/', 'packages/config/', 'packages/cli/', 'scripts/', '.github/'],
};
const DEFAULTS = {
  worktree: { gcTtlDays: 7, autoGcOnRun: true },
  timeouts: { approval_seconds: 1800 },
  paths: { constitution: '.factory/constitution.md' },
  sandbox: {
    enabled: true,
    network: { allow: ['api.anthropic.com', 'github.com'], blockTelemetry: false },
    resources: { cpuMs: 300_000, memMb: 4096 },
    codexFullAccessTasks: [],
  },
  discovery: { enabled: true, schedule: 'weekly', maxCandidates: 5 },
  filing: defaultFilingPolicy,
  ingest: { enabled: false, label: 'ready', lane: 'auto', maxPerCycle: 20 },
  environment: {
    ports: { enabled: true, range: [3100, 3999] },
    proxy: { enabled: false, port: 80, domain: 'factory.localhost' },
    processGroups: { graceMs: 5000 },
  },
};

describe('loadFactoryConfig', () => {
  it('ships the documented defaults', () => {
    expect(shipped).toMatchObject({
      ...DEFAULTS,
      worktree: { ...DEFAULTS.worktree, parent: '~/.factory/worktrees' },
      kpis: { defectWindowDays: 14 },
      sandbox: { ...DEFAULTS.sandbox, runtime: 'auto' },
      auto_failover: { enabled: true, cooldown_minutes: 30, fallback_model: 'claude-sonnet-5' },
      environment: {
        ports: { ...DEFAULTS.environment.ports, comment: expect.any(String) },
        proxy: { ...DEFAULTS.environment.proxy, comment: expect.any(String) },
      },
    });
    expect(Object.keys(shipped.environment.ports).sort()).toEqual(['comment', 'enabled', 'range']);
    expect(Object.keys(shipped.environment.proxy).sort()).toEqual(['comment', 'domain', 'enabled', 'port']);
    expect(resolveFilingPolicy(shipped)).toEqual(defaultFilingPolicy);
  });

  it('applies every default when a minimal config omits the optional blocks', async () => {
    const config = await loadMinimal();
    expect(config).toMatchObject(DEFAULTS);
    expect(config.discovery).toEqual(DEFAULTS.discovery);
    expect(config.filing).toEqual(defaultFilingPolicy);
    expect(config.ingest).toEqual(DEFAULTS.ingest);
    expect(resolveFilingPolicy(config)).toEqual(defaultFilingPolicy);
  });

  it.each<[string, Record<string, unknown>, (c: Config) => unknown, unknown]>([
    [
      'sandbox telemetry and full-access tasks (#2667)',
      { sandbox: { network: { blockTelemetry: true }, codexFullAccessTasks: ['build_codex'] } },
      (c) => [c.sandbox.network.blockTelemetry, c.sandbox.codexFullAccessTasks],
      [true, ['build_codex']],
    ],
    [
      'discovery',
      { discovery: { enabled: false, schedule: 'daily', maxCandidates: 3 } },
      (c) => c.discovery,
      { enabled: false, schedule: 'daily', maxCandidates: 3 },
    ],
    [
      'ingest',
      { ingest: { enabled: true, label: 'triaged', lane: 'nightly', maxPerCycle: 3 } },
      (c) => c.ingest,
      { enabled: true, label: 'triaged', lane: 'nightly', maxPerCycle: 3 },
    ],
    [
      'processGroups.graceMs',
      { environment: { processGroups: { graceMs: 9000 } } },
      (c) => c.environment.processGroups.graceMs,
      9000,
    ],
    ['sizeGate.mode stack', { sizeGate: { mode: 'stack' } }, (c) => resolveSizeGateMode(c), 'stack'],
  ])('parses a %s override', async (_name, extra, pick, expected) => {
    expect(pick(await loadMinimal(extra))).toEqual(expected);
  });

  it('resolves an unknown sizeGate.mode in a config file to stack', async () => {
    const { warn } = captureWarnings();
    try {
      expect(resolveSizeGateMode(await loadMinimal({ sizeGate: { mode: 'bogus' } }))).toBe('stack');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['an inverted port range', { ports: { enabled: true, range: [3999, 3100] } }],
    ['an out-of-range proxy port', { proxy: { enabled: true, port: 70000, domain: 'factory.localhost' } }],
  ])('rejects %s', async (_name, environment) => {
    await expect(loadMinimal({ environment })).rejects.toThrow();
  });
});

describe('loadFactoryConfigForRepo', () => {
  const load = async (value: unknown) => loadFactoryConfigForRepo(await writeJson(value));

  it('returns the shipped defaults when the path does not exist or only holds repo-namespace keys', async () => {
    expect(loadFactoryConfigForRepo(join(dir, 'does-not-exist.json'))).toEqual(shipped);
    expect(await load({ version: 1, models: { plan: 'claude-opus-5' }, providers: { openai: false } })).toEqual(
      shipped,
    );
  });

  it.each<[string, unknown, (c: Config) => unknown, unknown]>([
    [
      'a partial merge.auto keeps merge.comment',
      { merge: { auto: true } },
      (c) => [c.merge.auto, c.merge.comment],
      [true, shipped.merge.comment],
    ],
    ['filing.repo owner/name', { filing: { repo: 'acme/tools' } }, (c) => c.filing.repo, 'acme/tools'],
    [
      'arrays replaced wholesale',
      { environment: { ports: { range: [4000, 4100] } } },
      (c) => c.environment.ports.range,
      [4000, 4100],
    ],
    [
      'an intake overlay keeping enforce at warn',
      { version: 2, intake: { trustedApprovers: ['patrob'] } },
      (c) => [c.intake.trustedApprovers, c.intake.enforce],
      [['patrob'], 'warn'],
    ],
    [
      'sandbox.runtime keeping other sandbox defaults',
      { sandbox: { runtime: 'docker-sandbox' } },
      (c) => [c.sandbox.runtime, c.sandbox.enabled, c.sandbox.network.allow],
      ['docker-sandbox', shipped.sandbox.enabled, shipped.sandbox.network.allow],
    ],
    ['merge.admin', { merge: { admin: true } }, (c) => c.merge.admin, true],
    [
      'run.merge.auto/admin',
      { run: { merge: { auto: false, admin: true } } },
      (c) => c.run,
      { merge: { auto: false, admin: true } },
    ],
    [
      'run.merge.classifier (#1724)',
      { run: { merge: { classifier: true } } },
      (c) => c.run,
      { merge: { classifier: true } },
    ],
    ['adr.mandate', { adr: { mandate: true } }, (c) => c.adr.mandate, true],
    ['no workspace key', { merge: { auto: true } }, (c) => c.workspace.backend, 'host'],
    [
      'workspace.backend',
      { workspace: { backend: 'disposable-docker' } },
      (c) => c.workspace.backend,
      'disposable-docker',
    ],
    [
      'no sweep key',
      { merge: { auto: true } },
      (c) => c.sweep,
      { loopIntervalSeconds: 300, staleThresholdMultiplier: 2 },
    ],
    [
      'sweep overrides',
      { sweep: { heartbeatFile: '/tmp/hb', loopIntervalSeconds: 60, staleThresholdMultiplier: 3 } },
      (c) => c.sweep,
      { heartbeatFile: '/tmp/hb', loopIntervalSeconds: 60, staleThresholdMultiplier: 3 },
    ],
    ['no sizeGate.mode', {}, (c) => resolveSizeGateMode(c), 'stack'],
    ['run.branchPrefix', { run: { branchPrefix: 'Acme' } }, (c) => resolveBranchPrefix(c), 'acme'],
    ['no run.branchPrefix', { run: { merge: { auto: true } } }, (c) => resolveBranchPrefix(c), 'factory'],
  ])('merges %s', async (_name, value, pick, expected) => {
    expect(pick(await load(value))).toEqual(expected);
  });

  it('merges a mixed file: worktree.gcTtlDays overrides while worktree.parent stays default', async () => {
    const config = await load({ version: 1, models: { plan: 'claude-opus-5' }, worktree: { gcTtlDays: 30 } });
    expect(config.worktree.gcTtlDays).toBe(30);
    expect(config.worktree.parent).toBe(shipped.worktree.parent);
    expect(config.worktree).not.toHaveProperty('prefix');
  });

  it('has shipped defaults for the optional overlays', () => {
    expect(shipped.filing.repo).toBeUndefined();
    expect(shipped.merge.admin).toBe(false);
    expect(shipped.run).toBeUndefined();
    expect(shipped.workspace.backend).toBe('host');
  });

  it.each<[string, unknown, RegExp[]]>([
    ['a filing.repo that is not owner/name', { filing: { repo: 'nope' } }, [/owner\/name/]],
    ['a runtime-namespace type violation', { merge: { auto: 'yes' } }, [/merge\.auto/]],
    ['an invalid intake.enforce', { intake: { enforce: 'block' } }, [/intake\.enforce/]],
    ['a top-level array', [1, 2, 3], [/expected a JSON object/]],
    ['a top-level string', JSON.stringify('nope'), [/expected a JSON object/]],
    ['an invalid sandbox.runtime', { sandbox: { runtime: 'podman' } }, [/sandbox\.runtime/]],
    ['malformed JSON', '{ not valid json', [/Failed to parse/]],
    ...[0, 21, 2.5, '10'].map((v): [string, unknown, RegExp[]] => [
      `maxSlices ${JSON.stringify(v)}`,
      { sizeGate: { mode: 'slice', maxSlices: v } },
      [/sizeGate\.maxSlices/],
    ]),
    ...['', '!!!'].map((v): [string, unknown, RegExp[]] => [
      `run.branchPrefix ${JSON.stringify(v)}`,
      { run: { branchPrefix: v } },
      [/run\.branchPrefix: must contain at least one letter or digit/],
    ]),
  ])('rejects %s, naming the file', async (_name, value, patterns) => {
    const path = await writeJson(value);
    for (const re of patterns) expect(() => loadFactoryConfigForRepo(path)).toThrow(re);
    if (_name === 'malformed JSON' || _name === 'a runtime-namespace type violation') {
      expect(() => loadFactoryConfigForRepo(path)).toThrow(path);
    }
  });
});

describe('loadRoutesConfig', () => {
  it('ships a steward route with allowedTools and output and no model pin', () => {
    const route = loadRoutesConfig().routes.steward;
    expect(route).toEqual(expect.objectContaining({ tier: 'boss', allowedTools: [], output: 'json' }));
    expect(route.model).toBeUndefined();
  });

  it('parses a route declaring the optional requires field', async () => {
    const path = await writeJson({
      version: 1,
      routes: { build_codex: { tier: 'worker', description: 'stub', requires: 'codex' } },
    });
    expect(loadRoutesConfig(path).routes.build_codex.requires).toBe('codex');
  });

  it.each([
    ['an unsupported output', { plan: { tier: 'boss', description: 'stub', output: 'xml' } }],
    ['a route missing its description', { plan: { tier: 'boss' } }],
  ])('throws on %s', async (_name, routes) => {
    const path = await writeJson({ version: 1, routes });
    expect(() => loadRoutesConfig(path)).toThrow();
  });
});

describe('resolveSizeGateMode (#2048)', () => {
  const withMode = (mode?: string) => ({ ...shipped, sizeGate: mode === undefined ? {} : { mode } });
  let capture: ReturnType<typeof captureWarnings>;
  beforeEach(() => {
    capture = captureWarnings();
  });
  afterEach(() => capture.warn.mockRestore());

  it.each<[string | undefined, string, string | null]>([
    [undefined, 'stack', null],
    ['off', 'off', null],
    ['stack', 'stack', null],
    ['file', 'stack', '--stack'],
    ['slice', 'stack', '--stack'],
    ...['SLICE', 'OFF', ' off ', 'STACK', ' stack ', 'none', ''].map((m): [string, string, string] => [
      m,
      'stack',
      'off, stack',
    ]),
  ])('resolves %j to %s', (mode, expected, warning) => {
    expect(resolveSizeGateMode(mode === undefined ? shipped : withMode(mode))).toBe(expected);
    expect(capture.lines).toHaveLength(warning ? 1 : 0);
    if (warning) expect(capture.lines[0]).toContain(warning);
  });

  it('warns once for repeated resolves of the same config', () => {
    const config = withMode('file');
    resolveSizeGateMode(config);
    expect(resolveSizeGateMode(config)).toBe('stack');
    expect(capture.lines).toHaveLength(1);
  });

  it('isExplicitStackMode is true only for stack', () => {
    expect(isExplicitStackMode(withMode('stack'))).toBe(true);
    for (const mode of [undefined, 'file', 'slice', 'off', ' stack '])
      expect(isExplicitStackMode(withMode(mode))).toBe(false);
  });
});

describe('size gate parsing', () => {
  it('aliasDeprecatedSizeGateMode maps file and slice to stack with a warning and leaves the rest alone', () => {
    const lines: string[] = [];
    const warn = (line: string) => void lines.push(line);
    expect(aliasDeprecatedSizeGateMode('file', warn)).toBe('stack');
    expect(parseSizeGateMode(aliasDeprecatedSizeGateMode('slice', warn))).toBe('stack');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('--stack');
    lines.length = 0;
    for (const m of ['off', 'stack', 'bogus']) expect(aliasDeprecatedSizeGateMode(m, warn)).toBe(m);
    expect(lines).toEqual([]);
  });

  it('parseSizeGateMode passes off and stack and rejects everything else (#3835)', () => {
    expect(parseSizeGateMode('off')).toBe('off');
    expect(parseSizeGateMode('stack')).toBe('stack');
    for (const bad of ['file', 'slice', 'bogus', undefined, 1]) expect(parseSizeGateMode(bad)).toBeUndefined();
  });

  it('resolveSizeGateMaxSlices defaults to 10 and honors a configured value (ADR-0156)', () => {
    expect(resolveSizeGateMaxSlices({ ...shipped, sizeGate: { mode: 'slice' } })).toBe(10);
    expect(resolveSizeGateMaxSlices({ ...shipped, sizeGate: { mode: 'slice', maxSlices: 15 } })).toBe(15);
  });

  it('parseMaxSlices accepts whole numbers 1-20 only', () => {
    expect(parseMaxSlices('1')).toBe(1);
    expect(parseMaxSlices('20')).toBe(20);
    for (const bad of ['0', '21', '2.5', 'abc', '']) expect(parseMaxSlices(bad)).toBeUndefined();
  });
});

describe('env-overridable boolean settings', () => {
  type Flag = [string, (on: boolean | undefined) => Config, (c: Config, env: NodeJS.ProcessEnv) => boolean, string];
  const { ci: _ci, ...withoutCi } = shipped;
  it.each<Flag>([
    [
      'resolveSkipCI',
      (on) => (on === undefined ? (withoutCi as Config) : { ...shipped, ci: { skip: on, comment: '' } }),
      resolveSkipCI,
      'FACTORY_SKIP_CI',
    ],
    [
      'resolvePlanApproval',
      (on) => (on === undefined ? shipped : { ...shipped, plan_approval: { enabled: on } }),
      resolvePlanApproval,
      'FACTORY_APPROVE_PLAN',
    ],
    [
      'resolveDesignRegressionBlock',
      (on) => (on === undefined ? shipped : { ...shipped, design: { blockUnresolvedRegressions: on } }),
      resolveDesignRegressionBlock,
      'FACTORY_DESIGN_BLOCK_REGRESSIONS',
    ],
    [
      'resolveBuildPublish',
      (on) => (on === undefined ? shipped : { ...shipped, build: { ...shipped.build, publishFromBuild: on } }),
      resolveBuildPublish,
      'FACTORY_BUILD_PUBLISH',
    ],
    [
      'resolveIngestConfig',
      (on) => (on === undefined ? shipped : { ...shipped, ingest: { ...shipped.ingest, enabled: on } }),
      (c, env) => resolveIngestConfig(c, env).enabled,
      'FACTORY_AUTO_INGEST',
    ],
    [
      'resolveEnvironmentPorts',
      (on) => ({
        ...shipped,
        environment: { ...shipped.environment, ports: { enabled: on ?? true, range: [3100, 3999] } },
      }),
      (c, env) => resolveEnvironmentPorts(c, env).enabled,
      'FACTORY_ENV_PORTS',
    ],
    [
      'resolveEnvironmentProxy',
      (on) => ({
        ...shipped,
        environment: { ...shipped.environment, proxy: { enabled: on ?? false, port: 80, domain: 'factory.localhost' } },
      }),
      (c, env) => resolveEnvironmentProxy(c, env).enabled,
      'FACTORY_PROXY',
    ],
  ])('%s: env 1/0 beats config, unset falls back to config', (_name, configWith, resolve, envKey) => {
    expect(resolve(configWith(false), { [envKey]: '1' })).toBe(true);
    expect(resolve(configWith(true), { [envKey]: '0' })).toBe(false);
    expect(resolve(configWith(true), {})).toBe(true);
    expect(resolve(configWith(false), {})).toBe(false);
  });

  it('ships every such setting off except ports, and skipCI defaults false without a ci block', () => {
    expect(resolveSkipCI(withoutCi as Config, {})).toBe(false);
    expect(resolvePlanApproval(shipped, {})).toBe(false);
    expect(resolveDesignRegressionBlock(shipped, {})).toBe(false);
    expect(shipped.build.publishFromBuild).toBe(false);
    expect(resolveBuildPublish(shipped, {})).toBe(false);
    expect(resolveEnvironmentPorts(shipped, {})).toEqual({ enabled: true, range: [3100, 3999] });
    expect(resolveEnvironmentProxy(shipped, {})).toEqual({ enabled: false, port: 80, domain: 'factory.localhost' });
    expect(resolveIngestConfig(shipped, {})).toEqual({ enabled: false, label: 'ready', lane: 'auto', maxPerCycle: 20 });
  });

  it('resolveIngestConfig passes label/lane/maxPerCycle through from config', () => {
    const ingest = { enabled: true, label: 'triaged', lane: 'nightly', maxPerCycle: 3 };
    expect(resolveIngestConfig({ ...shipped, ingest }, {})).toEqual(ingest);
  });

  it.each<[string, (env: NodeJS.ProcessEnv) => boolean, string]>([
    ['resolveLocalOnly', resolveLocalOnly, 'FACTORY_LOCAL_ONLY'],
    ['resolveExperimental', resolveExperimental, 'FACTORY_EXPERIMENTAL'],
  ])('%s is true only for exactly "1"', (_name, resolve, key) => {
    expect(resolve({ [key]: '1' })).toBe(true);
    for (const v of ['0', 'true', 'yes', '']) expect(resolve({ [key]: v })).toBe(false);
    expect(resolve({})).toBe(false);
  });
});

describe('resolvePrClassifierPolicy (#1724)', () => {
  const withRepo = (classifier: boolean) => ({ ...shipped, run: { merge: { classifier } } });

  it('run.merge.classifier beats the env, and the flag beats everything', () => {
    expect(resolvePrClassifierPolicy(withRepo(false), { FACTORY_PR_CLASSIFIER: '1' })).toEqual({
      enabled: false,
      source: 'repo',
    });
    expect(resolvePrClassifierPolicy(withRepo(true), {})).toEqual({ enabled: true, source: 'repo' });
    expect(resolvePrClassifierPolicy(withRepo(false), {}, { classifier: true })).toEqual({
      enabled: true,
      source: 'flag',
    });
    expect(resolvePrClassifierPolicy(withRepo(true), { FACTORY_PR_CLASSIFIER: '1' }, { classifier: false })).toEqual({
      enabled: false,
      source: 'flag',
    });
  });
});

describe('resolveMergePolicy', () => {
  const legacy = (auto: boolean) => ({ ...shipped, merge: { ...shipped.merge, auto } });
  const run = (merge: Record<string, boolean>, base: Config = shipped) => ({ ...base, run: { merge } });
  const policy = (auto: boolean, admin: boolean, autoSrc: string, adminSrc: string) => ({
    auto,
    admin,
    sources: { auto: autoSrc, admin: adminSrc },
  });

  it.each<[string, Config, NodeJS.ProcessEnv, { auto?: boolean } | undefined, ReturnType<typeof policy>]>([
    ['legacy merge.auto true is a repo signal', legacy(true), {}, undefined, policy(true, false, 'repo', 'default')],
    [
      'FACTORY_MERGE=1 when merge.auto is false',
      legacy(false),
      { FACTORY_MERGE: '1' },
      undefined,
      policy(true, false, 'env', 'default'),
    ],
    [
      'run.merge.auto false is not overridden by FACTORY_MERGE=1',
      run({ auto: false }),
      { FACTORY_MERGE: '1' },
      undefined,
      policy(false, false, 'repo', 'default'),
    ],
    [
      'run.merge.auto true wins over a false legacy merge.auto',
      run({ auto: true }, legacy(false)),
      {},
      undefined,
      policy(true, false, 'repo', 'default'),
    ],
    [
      'run.merge.admin beats FACTORY_MERGE_ADMIN',
      run({ admin: true }),
      { FACTORY_MERGE_ADMIN: '0' },
      undefined,
      policy(false, true, 'default', 'repo'),
    ],
    ['FACTORY_MERGE_ADMIN=1', shipped, { FACTORY_MERGE_ADMIN: '1' }, undefined, policy(false, true, 'default', 'env')],
    ['all defaults', shipped, {}, undefined, policy(false, false, 'default', 'default')],
    [
      'run.merge.admin false is not overridden by FACTORY_MERGE_ADMIN=1',
      run({ admin: false }),
      { FACTORY_MERGE_ADMIN: '1' },
      undefined,
      policy(false, false, 'default', 'repo'),
    ],
    [
      'a true flag beats run.merge.auto false',
      run({ auto: false }),
      {},
      { auto: true },
      policy(true, false, 'flag', 'default'),
    ],
    [
      'a false flag beats run.merge.auto true and FACTORY_MERGE=1',
      run({ auto: true }),
      { FACTORY_MERGE: '1' },
      { auto: false },
      policy(false, false, 'flag', 'default'),
    ],
    ['an empty flag leaves repo precedence', legacy(true), {}, {}, policy(true, false, 'repo', 'default')],
    [
      'an undefined flag leaves env precedence',
      shipped,
      { FACTORY_MERGE: '1' },
      { auto: undefined },
      policy(true, false, 'env', 'default'),
    ],
  ])('%s', (_name, config, env, flag, expected) => {
    expect(resolveMergePolicy(config, env, flag)).toEqual(expected);
  });
});

describe('numeric settings', () => {
  it('resolveDefectWindowDays: positive env overrides, anything else falls back to config (14)', () => {
    expect(resolveDefectWindowDays(shipped, {})).toBe(14);
    expect(resolveDefectWindowDays(shipped, { FACTORY_DEFECT_WINDOW_DAYS: '3' })).toBe(3);
    for (const v of ['0', '-1', 'abc'])
      expect(resolveDefectWindowDays(shipped, { FACTORY_DEFECT_WINDOW_DAYS: v })).toBe(14);
  });

  it('resolveProcessGroupGraceMs: 5000 by default or without environment, else the configured value', () => {
    const { environment: _environment, ...rest } = shipped;
    expect(resolveProcessGroupGraceMs(shipped)).toBe(5000);
    expect(resolveProcessGroupGraceMs(rest as Config)).toBe(5000);
    expect(
      resolveProcessGroupGraceMs({
        ...shipped,
        environment: { ...shipped.environment, processGroups: { graceMs: 12000 } },
      }),
    ).toBe(12000);
  });

  it('resolveAutoFailover defaults to enabled, 30m cooldown, claude-sonnet-5 fallback, honoring a configured model', () => {
    expect(resolveAutoFailover(shipped)).toEqual({
      enabled: true,
      cooldownMs: 1_800_000,
      fallbackModel: 'claude-sonnet-5',
    });
    expect(
      resolveAutoFailover({
        ...shipped,
        auto_failover: { ...shipped.auto_failover, fallback_model: 'gpt-5.6-terra-medium' },
      }).fallbackModel,
    ).toBe('gpt-5.6-terra-medium');
  });

  it.each([true, false])(
    'resolveAutoFailover keeps saved policy authoritative over env when enabled is %s',
    (enabled) => {
      vi.stubEnv('FACTORY_AUTO_FAILOVER', enabled ? '0' : '1');
      vi.stubEnv('FACTORY_FAILOVER_COOLDOWN_MINUTES', '99');
      vi.stubEnv('FACTORY_FAILOVER_MODEL', 'stale-model');
      try {
        expect(
          resolveAutoFailover({
            ...shipped,
            auto_failover: { enabled, cooldown_minutes: 5, fallback_model: 'claude-sonnet-5' },
          }),
        ).toEqual({
          enabled,
          cooldownMs: 300_000,
          fallbackModel: 'claude-sonnet-5',
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe('resolveTimeouts', () => {
  const withTimeouts = (t: Partial<Config['timeouts']>) => ({ ...shipped, timeouts: { ...shipped.timeouts, ...t } });
  const all = { plan: 1800, build: 7200, check: 1800, approval: 1800, tests: 300 };

  it('preserves defaults, ignores invalid env values, and falls back when config fields are absent', () => {
    expect(shipped.timeouts.tests_seconds).toBe(300);
    expect(resolveTimeouts(shipped, {})).toMatchObject(all);
    expect(resolveTimeouts(shipped, { FACTORY_PLAN_TIMEOUT: 'abc', FACTORY_CHECK_TIMEOUT: '' })).toMatchObject(all);
    expect(resolveTimeouts({ ...shipped, timeouts: {} as Config['timeouts'] }, {})).toMatchObject(all);
  });

  it.each<[string, Partial<Config['timeouts']>, NodeJS.ProcessEnv, Partial<typeof all>]>([
    ['config plan_seconds', { plan_seconds: 900 }, {}, { plan: 900 }],
    ['env build over config', { build_seconds: 7200 }, { FACTORY_BUILD_TIMEOUT: '3600' }, { build: 3600 }],
    ['config approval_seconds', { approval_seconds: 900 }, {}, { approval: 900 }],
    ['env approval', {}, { FACTORY_APPROVAL_TIMEOUT: '60' }, { approval: 60 }],
    ['config tests_seconds', { tests_seconds: 1200 }, {}, { tests: 1200 }],
    ['env tests over config', { tests_seconds: 1200 }, { FACTORY_TESTS_TIMEOUT: '900' }, { tests: 900 }],
  ])('honors %s', (_name, t, env, expected) => {
    expect(resolveTimeouts(withTimeouts(t), env)).toMatchObject(expected);
  });

  it('reads from process.env when no env argument is passed', () => {
    vi.stubEnv('FACTORY_PLAN_TIMEOUT', '111');
    try {
      expect(resolveTimeouts(shipped).plan).toBe(111);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('resolveBranchPrefix', () => {
  it('defaults to "factory", uses a slug-normalized run.branchPrefix, and ignores FACTORY_BRANCH_PREFIX', () => {
    vi.stubEnv('FACTORY_BRANCH_PREFIX', 'compare-local');
    try {
      expect(resolveBranchPrefix()).toBe('factory');
      expect(resolveBranchPrefix({})).toBe('factory');
      expect(resolveBranchPrefix({ run: {} })).toBe('factory');
      expect(resolveBranchPrefix({ run: { branchPrefix: 'acme' } })).toBe('acme');
      expect(resolveBranchPrefix({ run: { branchPrefix: 'Acme Bots!' } })).toBe('acme-bots');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('paths and runtime issues', () => {
  it('getConstitutionsDir resolves a path ending in the constitutions directory', () => {
    expect(getConstitutionsDir()).toMatch(/constitutions$/);
  });

  it('shares only the daemon port lease registry across isolated delivery state roots', () => {
    vi.stubEnv('FACTORY_DAEMON_PORTS_DIR', '/tmp/daemon-ports');
    try {
      const first = getFactoryPaths('/tmp/first-run');
      const second = getFactoryPaths('/tmp/second-run');
      expect(first.ports).toBe('/tmp/daemon-ports/ports.json');
      expect(second.ports).toBe(first.ports);
      expect(second.portsLock).toBe(first.portsLock);
      expect(second.runLock).not.toBe(first.runLock);
      expect(second.events).not.toBe(first.events);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('factoryRuntimeConfigIssues returns nothing for {} and the path of a bad value (#2611)', () => {
    expect(factoryRuntimeConfigIssues({})).toEqual([]);
    const issues = factoryRuntimeConfigIssues({ sweep: { loopIntervalSeconds: 'soon' } });
    expect(issues.map((i) => i.path.join('.'))).toContain('sweep.loopIntervalSeconds');
  });
});
