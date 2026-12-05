import { describe, expect, it } from 'vitest';

import { type BranchProtectionClient, branchProtectionCheck } from './doctor-branch-protection.js';

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

type Stub = {
  admin?: boolean;
  protected: boolean | Error;
  classic?: { contexts?: string[]; checks?: { context: string }[] } | Error;
  rules?: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[] | Error;
};

const reply = async <T>(value: T | Error) => {
  if (value instanceof Error) throw value;
  return { data: value };
};

function client(stub: Stub): BranchProtectionClient {
  return {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main', permissions: { admin: stub.admin ?? true } } }),
        getBranch: async () => reply(stub.protected instanceof Error ? stub.protected : { protected: stub.protected }),
        getStatusChecksProtection: async () => reply(stub.classic ?? httpError(404)),
        getBranchRules: async () => reply(stub.rules ?? []),
      },
    },
  };
}

describe('branchProtectionCheck', () => {
  it('warns when the default branch is unprotected', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: false }));
    expect(row).toMatchObject({ name: 'branch protection', ok: false, optional: true });
    expect(row.detail).toBe('o/r@main is unprotected (GitHub reports protected: false)');
  });

  it('warns that protection could not be read on a 403, without claiming protected or unprotected', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: httpError(403) }));
    expect(row).toMatchObject({ ok: false, optional: true });
    expect(row.detail).toBe('could not read protection for o/r@main (HTTP 403)');
    expect(row.detail).not.toMatch(/is (un)?protected/);
  });

  it('does not call the branch unprotected when protected is false but rulesets are forbidden', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: false, rules: httpError(403) }));
    expect(row).toMatchObject({ ok: false, optional: true });
    expect(row.detail).toBe(
      'could not read protection for o/r@main: rulesets returned HTTP 403 (classic branch protection is off)',
    );
  });

  it('does not claim protection when the protected branch check list is forbidden', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: true, classic: httpError(403) }));
    expect(row).toMatchObject({ ok: false, optional: true });
    expect(row.detail).toContain('could not read branch protection (HTTP 403)');
  });

  it('lists required checks from branch protection and rulesets', async () => {
    const row = await branchProtectionCheck(
      'o/r',
      client({
        protected: true,
        classic: { contexts: ['ci'], checks: [{ context: 'ci' }, { context: 'lint' }] },
        rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e' }] } }],
      }),
    );
    expect(row).toEqual({
      name: 'branch protection',
      ok: true,
      detail: 'o/r@main is protected; required checks: ci, lint, e2e',
    });
  });

  it('treats a ruleset as protection when the branch flag is false', async () => {
    const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }];
    const row = await branchProtectionCheck('o/r', client({ protected: false, rules }));
    expect(row).toMatchObject({ ok: true, detail: 'o/r@main is protected; required checks: ci' });
  });

  it('calls the branch unprotected when its only rules do not gate merges', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: false, rules: [{ type: 'deletion' }] }));
    expect(row.detail).toBe('o/r@main is unprotected (GitHub reports protected: false)');
  });

  it('reads a 404 on required checks as no rule for an admin token', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: true }));
    expect(row).toEqual({ name: 'branch protection', ok: true, detail: 'o/r@main is protected; no required checks' });
  });

  it('reads a 404 on required checks as unreadable for a non-admin token', async () => {
    const row = await branchProtectionCheck('o/r', client({ protected: true, admin: false }));
    expect(row).toMatchObject({ ok: false, optional: true });
    expect(row.detail).toContain('could not read branch protection (HTTP 404)');
  });

  it('warns when the repo itself cannot be read', async () => {
    const bad = client({ protected: true });
    bad.rest.repos.get = async () => Promise.reject(httpError(403));
    const row = await branchProtectionCheck('o/r', bad);
    expect(row).toMatchObject({
      ok: false,
      optional: true,
      detail: 'could not read the default branch of o/r (HTTP 403)',
    });
  });

  it('skips without a repo or token', async () => {
    expect(await branchProtectionCheck(undefined, undefined)).toMatchObject({ ok: true, optional: true });
  });
});
