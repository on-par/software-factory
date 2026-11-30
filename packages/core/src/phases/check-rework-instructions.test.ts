import { workKeyFromIssue } from '../work/work-key.js';
import { describe, expect, it } from 'vitest';

import type { CheckSummary, Constitution } from '../types/index.js';
import { REWORK_READ_RULE, reworkWorker } from './check.js';

describe('reworkWorker extraInstructions (#2816)', () => {
  const summaryOf = (checker: string, details: string): CheckSummary => ({
    failures: 1,
    passes: 0,
    skips: 0,
    total: 1,
    results: [{ checker, result: 'FAIL', details }],
  });
  const summary = summaryOf('ci_codeql', 'js/xss at a.ts:3 — bad');

  async function promptFor(
    opts: {
      extraInstructions?: string;
      summary?: CheckSummary;
      verifyInstruction?: string;
      constitution?: Constitution;
    } = {},
  ): Promise<string> {
    const prompts: string[] = [];
    const router = {
      run: async (_task: string, prompt: string) => {
        prompts.push(prompt);
        return { model: 'm', output: 'ok', exitCode: 0, attempts: [] };
      },
    } as any;
    await reworkWorker({
      issue: workKeyFromIssue(1),
      worktree: '/tmp/wt',
      specPath: '/tmp/spec.md',
      summary: opts.summary ?? summary,
      constitution: opts.constitution ?? null,
      router,
      log: () => {},
      ...(opts.extraInstructions ? { extraInstructions: opts.extraInstructions } : {}),
      ...(opts.verifyInstruction ? { verifyInstruction: opts.verifyInstruction } : {}),
    });
    return prompts[0];
  }

  it('adds extraInstructions as step 5', async () => {
    const prompt = await promptFor({ extraInstructions: 'Suppression is forbidden.' });
    expect(prompt).toContain('### ci_codeql\njs/xss at a.ts:3 — bad');
    expect(prompt).toContain('4. Commit the repair with a clear message.\n5. Suppression is forbidden.\n\nDo not push');
  });

  it('leaves the prompt without suppression text and keeps the exact default instruction 3 when unset (#3260)', async () => {
    const prompt = await promptFor();
    expect(prompt).not.toMatch(/suppress/i);
    expect(prompt).not.toContain('5. ');
    expect(prompt).toContain('3. Re-run only the failing command or the smallest relevant verification command.\n4.');
  });

  it('tells the worker to read the code at each failing location before changing it (#3372)', async () => {
    const prompt = await promptFor({ summary: summaryOf('tests', 'FAIL src/a.test.ts > adds\n  at src/a.ts:12') });
    expect(prompt).toContain(`1. ${REWORK_READ_RULE} Then make one focused repair pass.`);
    expect(prompt).toContain('Change only files necessary to address the listed failures.');
    expect(prompt.split(REWORK_READ_RULE).length).toBe(2);
  });

  it('replaces instruction 3 with verifyInstruction (#3260)', async () => {
    const prompt = await promptFor({ verifyInstruction: 'Re-run only the affected tests: `x`.' });
    expect(prompt).toContain('3. Re-run only the affected tests: `x`.\n4. Commit');
    expect(prompt).not.toContain('smallest relevant verification command');
  });

  it('renders only the standards view of the constitution (#1599)', async () => {
    const prompt = await promptFor({
      constitution: {
        product: 'p',
        version: 1,
        checkers: [],
        requireTests: false,
        body: '## Conventions\n\nUse tabs.\n\n## Repository layout\n\nsrc/ holds code\n',
        path: '/tmp/p.md',
        source: 'bundled',
      },
    });
    expect(prompt).toContain('Use tabs.');
    expect(prompt).not.toContain('src/ holds code');
  });
});
