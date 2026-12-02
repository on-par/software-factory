import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import type { FetchLike, FetchLikeResponse } from './github.js';
import { createGitHubContentsReader, DEFAULT_GITHUB_API_BASE_URL, DEFAULT_MAX_FILE_BYTES } from './github.js';
import type { DegradeEvent } from './reader.js';

function textResponse(status: number, raw: string, headers: Record<string, string> = {}): FetchLikeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name] ?? null },
    text: async () => raw,
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): FetchLikeResponse {
  return textResponse(status, JSON.stringify(body), headers);
}

interface Call {
  url: string;
  headers: Record<string, string>;
}

function stubFetch(handler: (url: string) => FetchLikeResponse): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    return handler(url);
  };
  return { fetch, calls };
}

function fileBody(content: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base64 = Buffer.from(content, 'utf8').toString('base64');
  return { type: 'file', size: Buffer.byteLength(content, 'utf8'), encoding: 'base64', content: base64, ...overrides };
}

function collectDegrades() {
  const events: DegradeEvent[] = [];
  const onDegrade = (event: DegradeEvent): void => {
    events.push(event);
  };
  return { events, onDegrade };
}

function reader(options: Omit<Parameters<typeof createGitHubContentsReader>[0], 'owner' | 'repo'> = {}) {
  return createGitHubContentsReader({ owner: 'o', repo: 'r', ...options });
}

const BASE = `${DEFAULT_GITHUB_API_BASE_URL}/repos/o/r/contents`;

describe('createGitHubContentsReader URL and headers', () => {
  it.each([
    [{}, 'a.md', `${BASE}/a.md`],
    [{ ref: 'main' }, 'a.md', `${BASE}/a.md?ref=main`],
    [{ baseUrl: 'https://ghe.example.com/api/v3/' }, 'a.md', 'https://ghe.example.com/api/v3/repos/o/r/contents/a.md'],
    [{ baseUrl: 'https://ghe.example.com/api/v3' }, 'a.md', 'https://ghe.example.com/api/v3/repos/o/r/contents/a.md'],
    [{}, 'docs/my file #1.md', `${BASE}/docs/my%20file%20%231.md`],
  ])('builds the URL for %o and %s', async (options, path, url) => {
    const { fetch, calls } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    await reader({ ...options, fetch }).readFile(path);
    expect(calls[0]?.url).toBe(url);
  });

  it('sends Authorization only when a token is supplied', async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    await reader({ token: 'secret', fetch }).readFile('a.md');
    await reader({ fetch }).readFile('a.md');
    expect(calls[0]?.headers.Authorization).toBe('Bearer secret');
    expect(calls[1]?.headers.Authorization).toBeUndefined();
  });

  it('requests the repo root with no trailing slash', async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse(200, []));
    await reader({ fetch }).readDir('');
    expect(calls[0]?.url).toBe(BASE);
  });

  it('falls back to the global fetch when none is injected', async () => {
    const { fetch: globalFetchStub, calls } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    const original = (globalThis as { fetch?: FetchLike }).fetch;
    (globalThis as { fetch?: FetchLike }).fetch = globalFetchStub;
    try {
      expect(await reader().readFile('a.md')).toEqual({ path: 'a.md', text: 'hi', size: 2 });
      expect(calls).toHaveLength(1);
    } finally {
      (globalThis as { fetch?: FetchLike }).fetch = original;
    }
  });
});

describe('createGitHubContentsReader readFile happy path', () => {
  it.each(['hello world', 'héllo wörld 🚀 日本語', 'line one\r\nline two\r\n'])(
    'round-trips %j byte-for-byte',
    async (text) => {
      const { fetch } = stubFetch(() => jsonResponse(200, fileBody(text)));
      expect(await reader({ fetch }).readFile('a.md')).toEqual({
        path: 'a.md',
        text,
        size: Buffer.byteLength(text, 'utf8'),
      });
    },
  );

  it('returns the normalized path', async () => {
    const { fetch } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    expect((await reader({ fetch }).readFile('./a//b.md'))?.path).toBe('a/b.md');
  });

  it('defaults size to 0 when the response omits it', async () => {
    const content = Buffer.from('hi', 'utf8').toString('base64');
    const { fetch } = stubFetch(() => jsonResponse(200, { type: 'file', encoding: 'base64', content }));
    expect(await reader({ fetch }).readFile('a.md')).toEqual({ path: 'a.md', text: 'hi', size: 0 });
  });
});

const NUL_CONTENT = Buffer.from(`a${String.fromCharCode(0)}b`, 'utf8').toString('base64');

describe('createGitHubContentsReader readFile degradations', () => {
  it.each<[string, FetchLikeResponse, Record<string, unknown>]>([
    ['404', jsonResponse(404, {}), { reason: 'not-found', status: 404 }],
    ['401', jsonResponse(401, {}), { reason: 'unauthorized', status: 401 }],
    [
      '403 rate limit',
      jsonResponse(403, {}, { 'x-ratelimit-remaining': '0' }),
      { reason: 'rate-limited', status: 403 },
    ],
    ['403', jsonResponse(403, {}), { reason: 'unauthorized', status: 403 }],
    ['429', jsonResponse(429, {}), { reason: 'rate-limited', status: 429 }],
    ['500', jsonResponse(500, {}), { reason: 'invalid-response', status: 500 }],
    ['array body', jsonResponse(200, [{ name: 'x', path: 'a.md/x', type: 'file' }]), { reason: 'wrong-type' }],
    ['size above max', jsonResponse(200, fileBody('hi', { size: 100 })), { reason: 'too-large' }],
    [
      'encoding none',
      jsonResponse(200, { type: 'file', size: 5, encoding: 'none', content: '' }),
      { reason: 'too-large' },
    ],
    [
      'encoding utf-8',
      jsonResponse(200, { type: 'file', size: 2, encoding: 'utf-8', content: 'hi' }),
      { reason: 'unsupported-content' },
    ],
    [
      'NUL byte',
      jsonResponse(200, { type: 'file', size: 3, encoding: 'base64', content: NUL_CONTENT }),
      { reason: 'unsupported-content' },
    ],
  ])('%s degrades', async (_label, response, event) => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() => response);
    expect(await reader({ maxFileBytes: 10, fetch, onDegrade }).readFile('a.md')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: 'a.md', ...event }]);
  });

  it.each<[string, FetchLike, Record<string, unknown>]>([
    ['non-JSON body', async () => textResponse(200, 'not json{'), { reason: 'invalid-response' }],
    [
      'rejecting fetch',
      async () => {
        throw new Error('boom');
      },
      { reason: 'network', detail: 'boom' },
    ],
    [
      'rejecting text()',
      async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => {
          throw new Error('stream reset');
        },
      }),
      { reason: 'invalid-response', detail: 'stream reset' },
    ],
  ])('%s degrades', async (_label, fetch, event) => {
    const { events, onDegrade } = collectDegrades();
    expect(await reader({ fetch, onDegrade }).readFile('a.md')).toBeUndefined();
    expect(events).toEqual([expect.objectContaining({ operation: 'readFile', path: 'a.md', ...event })]);
  });

  it("'../escape' -> invalid-path and never calls fetch", async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch, calls } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    expect(await reader({ fetch, onDegrade }).readFile('../escape')).toBeUndefined();
    expect(events).toEqual([{ operation: 'readFile', path: '../escape', reason: 'invalid-path' }]);
    expect(calls).toHaveLength(0);
  });
});

describe('createGitHubContentsReader readDir', () => {
  it('maps entries and sorts by path, keeping order for equal paths', async () => {
    const { fetch } = stubFetch(() =>
      jsonResponse(200, [
        { name: 'b.md', path: 'dir/b.md', type: 'file' },
        { name: 'a', path: 'dir/a', type: 'dir' },
        { name: 'a-again', path: 'dir/a', type: 'file' },
      ]),
    );
    expect(await reader({ fetch }).readDir('dir')).toEqual([
      { name: 'a', path: 'dir/a', type: 'dir' },
      { name: 'a-again', path: 'dir/a', type: 'file' },
      { name: 'b.md', path: 'dir/b.md', type: 'file' },
    ]);
  });

  it('drops symlink, submodule, and malformed entries with no degrade event', async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() =>
      jsonResponse(200, [
        { name: 'link', path: 'dir/link', type: 'symlink' },
        { name: 'sub', path: 'dir/sub', type: 'submodule' },
        { name: 'bad' },
        null,
        'not-an-object',
        { name: 'ok.md', path: 'dir/ok.md', type: 'file' },
      ]),
    );
    expect(await reader({ fetch, onDegrade }).readDir('dir')).toEqual([
      { name: 'ok.md', path: 'dir/ok.md', type: 'file' },
    ]);
    expect(events).toEqual([]);
  });

  it('object body (path is a file) -> wrong-type + EMPTY_DIR', async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() => jsonResponse(200, fileBody('hi')));
    expect(await reader({ fetch, onDegrade }).readDir('a.md')).toEqual([]);
    expect(events).toEqual([{ operation: 'readDir', path: 'a.md', reason: 'wrong-type' }]);
  });

  it('404 -> not-found + EMPTY_DIR', async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() => jsonResponse(404, { message: 'Not Found' }));
    expect(await reader({ fetch, onDegrade }).readDir('nope')).toEqual([]);
    expect(events).toEqual([{ operation: 'readDir', path: 'nope', reason: 'not-found', status: 404 }]);
  });
});

describe('createGitHubContentsReader exists', () => {
  it.each([fileBody('hi'), []])('is true for body %j', async (body) => {
    const { fetch } = stubFetch(() => jsonResponse(200, body));
    expect(await reader({ fetch }).exists('a.md')).toBe(true);
  });

  it('is false on 404 with onDegrade never called', async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() => jsonResponse(404, { message: 'Not Found' }));
    expect(await reader({ fetch, onDegrade }).exists('nope')).toBe(false);
    expect(events).toEqual([]);
  });

  it('is false on 403 with an exists onDegrade event', async () => {
    const { events, onDegrade } = collectDegrades();
    const { fetch } = stubFetch(() => jsonResponse(403, { message: 'forbidden' }));
    expect(await reader({ fetch, onDegrade }).exists('a.md')).toBe(false);
    expect(events).toEqual([{ operation: 'exists', path: 'a.md', reason: 'unauthorized', status: 403 }]);
  });
});

describe('createGitHubContentsReader robustness', () => {
  it('degrades network / global fetch unavailable when no fetch is available', async () => {
    const { events, onDegrade } = collectDegrades();
    const original = (globalThis as { fetch?: FetchLike }).fetch;
    delete (globalThis as { fetch?: FetchLike }).fetch;
    try {
      expect(await reader({ onDegrade }).readFile('a.md')).toBeUndefined();
      expect(events).toEqual([
        { operation: 'readFile', path: 'a.md', reason: 'network', detail: 'global fetch is unavailable' },
      ]);
    } finally {
      (globalThis as { fetch?: FetchLike }).fetch = original;
    }
  });

  it('does not reject when onDegrade throws', async () => {
    const { fetch } = stubFetch(() => jsonResponse(404, { message: 'Not Found' }));
    const onDegrade = (): void => {
      throw new Error('observer exploded');
    };
    await expect(reader({ fetch, onDegrade }).readFile('a.md')).resolves.toBeUndefined();
  });
});

describe('DEFAULT_MAX_FILE_BYTES', () => {
  it('is one million bytes', () => {
    expect(DEFAULT_MAX_FILE_BYTES).toBe(1_000_000);
  });
});
