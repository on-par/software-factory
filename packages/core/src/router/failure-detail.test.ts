import { describe, expect, it } from 'vitest';

import { HarnessError } from '../harness/index.js';
import { describeFailureDetail, redactSecrets } from './failure-detail.js';

const boom = (fields: Record<string, unknown>) => Object.assign(new Error('boom'), fields);

describe('describeFailureDetail', () => {
  it('includes every recognized field from a child-process-shaped error', () => {
    const detail = describeFailureDetail(
      Object.assign(new Error('Command failed: claude -p …'), {
        code: 'EAGAIN',
        exitCode: 1,
        signal: 'SIGKILL',
        killed: true,
        stderr: 'boom',
        tracePath: '/tmp/t.json',
      }),
    );

    for (const part of [
      'msg="Command failed: claude -p …"',
      'code=EAGAIN',
      'exitCode=1',
      'signal=SIGKILL',
      'killed=true',
      'stderr="boom"',
      'trace=/tmp/t.json',
    ]) {
      expect(detail).toContain(part);
    }
  });

  it.each([
    [new Error('x'), 'msg="x"'],
    [new Error('a'.repeat(250)), `msg="${'a'.repeat(200)}…"`],
    [new Error('line one\n\n  line two\ttabbed'), 'msg="line one line two tabbed"'],
    ['string boom', 'string boom'],
    [null, ''],
    [undefined, ''],
  ])('renders %j exactly as %j', (err, expected) => {
    expect(describeFailureDetail(err)).toBe(expected);
  });

  it.each([
    ['details.tracePath', { message: 'boom', details: { tracePath: '/tmp/t.json' } }, ['trace=/tmp/t.json'], []],
    [
      'top-level stdout',
      boom({ stdout: 'Invalid API key · Please run /login' }),
      ['stdout="Invalid API key · Please run /login"'],
      [],
    ],
    [
      'details.stdout',
      { message: 'boom', details: { stdout: 'Invalid API key · Please run /login' } },
      ['stdout="Invalid API key · Please run /login"'],
      [],
    ],
    ['overlong stdout', boom({ stdout: 'c'.repeat(500) }), [`stdout="${'c'.repeat(400)}…"`], []],
    ['overlong stderr', boom({ stderr: 'b'.repeat(500) }), [`stderr="${'b'.repeat(400)}…"`], []],
    ['secret in stdout', boom({ stdout: 'token: hunter2 rest' }), ['stdout="token: [redacted] rest"'], ['hunter2']],
    [
      'diagnostic over stdout',
      new HarnessError('claude CLI process exited 1', 'usage_cap', {
        exitCode: 1,
        stdout: `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${'x'.repeat(500)}`,
        diagnostic: 'You have reached your monthly limit.',
      }),
      ['diagnostic="You have reached your monthly limit."'],
      ['stdout="'],
    ],
    [
      'stdout without diagnostic',
      new HarnessError('claude CLI process exited 1', 'error', { exitCode: 1, stdout: 'plain stdout' }),
      ['stdout="plain stdout"'],
      ['diagnostic="'],
    ],
    [
      'overlong diagnostic',
      new HarnessError('boom', 'usage_cap', { exitCode: 1, diagnostic: 'd'.repeat(500) }),
      [`diagnostic="${'d'.repeat(400)}…"`],
      [],
    ],
    [
      'HarnessError details bag',
      new HarnessError('claude CLI died', 'unknown', { exitCode: 1, stderr: 'oops', signal: 'SIGTERM' }),
      ['exitCode=1', 'stderr="oops"', 'signal=SIGTERM'],
      [],
    ],
  ] as const)('renders %s', (_n, err, contains, excludes) => {
    const detail = describeFailureDetail(err);
    for (const part of contains) expect(detail).toContain(part);
    for (const part of excludes) expect(detail).not.toContain(part);
  });

  it.each([
    ['sk-ant-api03-abcdef1234567890', 'sk-ant-api03-abcdef1234567890'],
    ['ghp_abc123DEF456', 'ghp_abc123DEF456'],
    ['Bearer eyJhbGciOi.something', 'eyJhbGciOi.something'],
    ['ANTHROPIC_API_KEY=sk-live-xyz', 'sk-live-xyz'],
    ['token: hunter2', 'hunter2'],
  ])('redacts secret-shaped substrings: %s', (raw, secret) => {
    const detail = describeFailureDetail(new Error(raw));

    expect(detail).toContain('[redacted]');
    expect(detail).not.toContain(secret);
  });
});

describe('redactSecrets', () => {
  it.each([
    ['sk-ant-api03-abcdef1234567890', '[redacted]'],
    ['sk-abcdefghijklmnopqrstuvwxyz', '[redacted]'],
    ['ghp_abc123DEF456', '[redacted]'],
    ['github_pat_abc123DEF456', '[redacted]'],
    ['Bearer eyJhbGciOi.something', 'Bearer [redacted]'],
    ['ANTHROPIC_API_KEY=sk-live-xyz', 'ANTHROPIC_API_KEY=[redacted]'],
    ['token: hunter2', 'token: [redacted]'],
  ])('redacts %s', (raw, expected) => {
    expect(redactSecrets(raw)).toBe(expected);
  });
});
