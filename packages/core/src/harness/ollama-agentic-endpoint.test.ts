import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModelsConfig } from '../config/index.js';
import { ModelRegistry } from '../models/index.js';
import { makeContractRequest } from './contract.js';
import { OllamaAgenticHarness } from './ollama-agentic.js';
import { createTempDirs } from './temp-dir.js';

const modelsConfig: ModelsConfig = {
  version: 1,
  models: {
    'local-agentic-model': {
      provider: 'ollama',
      tier: 'worker',
      costPerMtokInput: 0,
      costPerMtokOutput: 0,
      contextWindow: 32768,
      capabilities: [],
      envKey: null,
      harness: 'ollama-agentic',
      providerModel: 'qwen3.5:9b',
      providerOptions: { num_ctx: 8192 },
    },
  },
  tiers: { worker: ['local-agentic-model'] },
  failover: { triggers: ['rate_limit', 'unavailable', 'auth'], maxRetries: 2, cooldownMs: 0 },
  routingRules: {},
};

const registry = new ModelRegistry(modelsConfig);

const proposal = JSON.stringify({
  summary: 'add first-green marker',
  changes: [{ file: 'docs/local-small-first-green.md', find: '', replace: '# Local-Small First Green\n' }],
  verifyCommand: 'test -f docs/local-small-first-green.md',
});

const tmp = createTempDirs();
afterEach(async () => {
  vi.unstubAllEnvs();
  await tmp.cleanup();
});

describe('OllamaAgenticHarness base URL override', () => {
  it('falls back to the default endpoint when OLLAMA_BASE_URL is empty', async () => {
    vi.stubEnv('OLLAMA_BASE_URL', '');
    const worktree = await tmp.make('ollama-agentic-endpoint-');
    const urls: string[] = [];
    const harness = new OllamaAgenticHarness(
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => '',
          json: async () => ({ message: { content: proposal } }),
        };
      },
      async () => ({ stdout: '', stderr: '' }),
    );

    await harness.run(makeContractRequest({ model: 'local-agentic-model', registry, worktree }));

    expect(urls[0]).toBe('http://127.0.0.1:11434/api/chat');
  });
});
