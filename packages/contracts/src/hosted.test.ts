import { describe, expect, it } from 'vitest';

import {
  HOSTED_EXEC_FLAG,
  HostedArtifactRefSchema,
  HostedJobEventSchema,
  HostedJobRequestSchema,
  HostedJobResultSchema,
  ProviderSessionBundleSchema,
  RunnerLeaseSchema,
  hostedExecEnabled,
  runHostedContractDemo,
} from './hosted.js';
import { deserialize, serialize } from './serde.js';

const baseRequest = {
  jobId: 'job-1',
  repoSlug: 'on-par/software-factory',
  taskPayload: 'do the thing',
  requiredCapabilities: ['git', 'node'],
  requiredAuthority: 'repo:write',
  status: 'requested',
  createdAt: '2026-08-19T00:00:00.000Z',
};

const baseEvent = {
  jobId: 'job-1',
  type: 'requested',
  ts: '2026-08-19T00:00:00.000Z',
  severity: 'info',
  message: 'hosted job requested',
};

const baseLease = {
  runnerId: 'runner-1',
  leaseId: 'lease-1',
  jobId: 'job-1',
  expiresAt: '2026-08-19T01:00:00.000Z',
  heartbeatIntervalMs: 30_000,
};

const baseResult = {
  jobId: 'job-1',
  outcome: 'completed',
  summary: 'hosted job completed',
  finishedAt: '2026-08-19T01:00:00.000Z',
};

const baseArtifact = { name: 'build.log', ref: '/artifacts/job-1/build.log', kind: 'log' };

const baseBundle = {
  provider: 'codex-oauth',
  jobId: 'job-1',
  mountPath: '/root/.codex',
  secrets: [{ name: 'oauth_token', handle: 'handle-1' }],
};

const schemas = {
  request: [HostedJobRequestSchema, baseRequest],
  lease: [RunnerLeaseSchema, baseLease],
  event: [HostedJobEventSchema, baseEvent],
  result: [HostedJobResultSchema, baseResult],
  artifact: [HostedArtifactRefSchema, baseArtifact],
  bundle: [ProviderSessionBundleSchema, baseBundle],
} as const;

type SchemaKey = keyof typeof schemas;

describe('hosted contract schemas', () => {
  it('round-trips each fixture through serde', () => {
    expect(deserialize(HostedJobRequestSchema, serialize(HostedJobRequestSchema, baseRequest))).toEqual(baseRequest);
    expect(deserialize(RunnerLeaseSchema, serialize(RunnerLeaseSchema, baseLease))).toEqual(baseLease);
    expect(deserialize(HostedJobEventSchema, serialize(HostedJobEventSchema, baseEvent))).toEqual(baseEvent);
    expect(deserialize(HostedJobResultSchema, serialize(HostedJobResultSchema, baseResult))).toEqual(baseResult);
    expect(deserialize(ProviderSessionBundleSchema, serialize(ProviderSessionBundleSchema, baseBundle))).toEqual(
      baseBundle,
    );
  });

  it.each(Object.keys(schemas) as SchemaKey[])('%s parses its base fixture', (key) => {
    const [schema, base] = schemas[key];
    expect(schema.parse(base)).toEqual(base);
  });

  it.each<[SchemaKey, Record<string, unknown>]>([
    ['request', { status: 'canceled' }],
    ['event', { type: 'cleaned' }],
    ['event', { type: 'canceled' }],
    ['event', { type: 'watchdog' }],
    ['result', { outcome: 'canceled', summary: 'hosted job canceled: operator request' }],
    [
      'result',
      {
        outcome: 'failed',
        exitCode: 1,
        failurePhase: 'run',
        logsTail: 'last 2000 chars of logs',
        artifacts: [{ name: 'build.log', ref: '/artifacts/job-1/build.log', kind: 'log', sizeBytes: 128 }],
      },
    ],
    ['artifact', { sizeBytes: 42, sha256: 'deadbeef' }],
    ['bundle', { provider: 'claude-code-oauth' }],
    ['bundle', { provider: 'opencode-go-oauth' }],
    ['bundle', { provider: 'pi-dev' }],
  ])('%s accepts %j', (key, patch) => {
    const [schema, base] = schemas[key];
    const value = { ...base, ...patch };
    expect(schema.parse(value)).toEqual(value);
  });

  it.each<[SchemaKey, Record<string, unknown>]>([
    ['request', { jobId: undefined }],
    ['request', { requiredCapabilities: undefined }],
    ['request', { status: 'exploded' }],
    ['lease', { heartbeatIntervalMs: undefined }],
    ['lease', { heartbeatIntervalMs: 0 }],
    ['event', { message: undefined }],
    ['event', { type: 'unknown' }],
    ['event', { severity: 'critical' }],
    ['result', { summary: undefined }],
    ['result', { outcome: 'exploded' }],
    ['result', { failurePhase: 'deploy' }],
    ['artifact', { ref: undefined }],
    ['artifact', { sizeBytes: -1 }],
    ['bundle', { provider: 'nope' }],
    ['bundle', { secrets: [] }],
    ['bundle', { secrets: [{ name: 'oauth_token' }] }],
  ])('%s rejects %j', (key, patch) => {
    const [schema, base] = schemas[key];
    expect(() => schema.parse({ ...base, ...patch })).toThrow();
  });
});

describe('hostedExecEnabled', () => {
  it.each([
    [{}, false],
    [{ [HOSTED_EXEC_FLAG]: '0' }, false],
    [{ [HOSTED_EXEC_FLAG]: 'true' }, false],
    [{ [HOSTED_EXEC_FLAG]: '1' }, true],
  ])('%j -> %s', (env, expected) => {
    expect(hostedExecEnabled(env)).toBe(expected);
  });
});

describe('runHostedContractDemo', () => {
  it('constructs nothing when disabled', () => {
    const result = runHostedContractDemo({});
    expect(result.enabled).toBe(false);
    expect(result.request).toBeUndefined();
    expect(result.event).toBeUndefined();
    expect(result.lease).toBeUndefined();
    expect(result.trace).toBe('hosted execution disabled — local path unchanged');
  });

  it('returns the full trace when enabled', () => {
    const result = runHostedContractDemo({ [HOSTED_EXEC_FLAG]: '1' });
    expect(result.enabled).toBe(true);
    expect(result.trace).toBe('job requested -> event emitted -> runner leaseable');
    expect(result.request).toBeDefined();
    expect(result.event).toBeDefined();
    expect(result.lease).toBeDefined();
    expect(result.request?.jobId).toBe(result.event?.jobId);
    expect(result.event?.jobId).toBe(result.lease?.jobId);
  });
});
