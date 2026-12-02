import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { CodingHarness, HarnessRequest, HarnessResult } from './types.js';

export const STUB_CHANGE_FILE = 'agent-factory-stub.md';

function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function writeSpec(path: string, step: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `# Stub spec\n\nWritten by the stub agent in step ${step}.\n\n## Acceptance\n\n- ${STUB_CHANGE_FILE} records each build round.\n`,
  );
}

export class StubHarness implements CodingHarness {
  readonly id = 'stub';

  run(request: HarnessRequest): Promise<HarnessResult> {
    const usage = { inputTokens: approxTokens(request.prompt), outputTokens: 16, costUsd: 0 };
    if (request.role === 'review') {
      return Promise.resolve({ output: 'The stub reviewer found nothing to fix.\nVERDICT: PASS', usage });
    }
    const spec = join(request.worktree, request.specPath);
    if (!existsSync(spec)) {
      writeSpec(spec, request.step);
      return Promise.resolve({ output: `wrote ${request.specPath}`, usage });
    }
    appendFileSync(join(request.worktree, STUB_CHANGE_FILE), `- ${request.step}\n`);
    return Promise.resolve({ output: `updated ${STUB_CHANGE_FILE}`, usage });
  }
}
