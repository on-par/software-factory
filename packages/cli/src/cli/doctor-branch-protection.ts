import type { DoctorCheck } from './doctor.js';

const NAME = 'branch protection';

type Repo = { owner: string; repo: string };
type Branch = Repo & { branch: string };
type Call<A, D> = (args: A) => Promise<{ data: D }>;
type CheckList = { context: string }[];

export interface BranchProtectionClient {
  rest: {
    repos: {
      get: Call<Repo, { default_branch: string }>;
      getBranch: Call<Branch, { protected: boolean }>;
      getStatusChecksProtection: Call<Branch, { contexts?: string[]; checks?: CheckList }>;
      getBranchRules: Call<
        Branch & { per_page: number },
        { type: string; parameters?: { required_status_checks?: CheckList; [key: string]: unknown } }[]
      >;
    };
  };
}

type Read<T> = { ok: true; value: T } | { ok: false; why: string };

const statusOf = (err: unknown): unknown => (err as { status?: unknown } | null)?.status;

const failure = (err: unknown): string => {
  const status = statusOf(err);
  return typeof status === 'number' ? `HTTP ${status}` : err instanceof Error ? err.message : String(err);
};

async function read<T>(call: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await call() };
  } catch (err) {
    return { ok: false, why: failure(err) };
  }
}

const unreadable = (detail: string): DoctorCheck => ({
  name: NAME,
  ok: false,
  optional: true,
  detail,
  fix: 'use a token with read access to repository administration, or check the protection settings on GitHub',
});

export async function branchProtectionCheck(
  ghRepo: string | undefined,
  octokit: BranchProtectionClient | undefined,
): Promise<DoctorCheck> {
  if (!ghRepo || !octokit) return { name: NAME, ok: true, optional: true, detail: 'skipped — no GitHub repo or token' };
  const [owner, repo] = ghRepo.split('/');
  const repos = octokit.rest.repos;

  const meta = await read(async () => (await repos.get({ owner, repo })).data.default_branch);
  if (!meta.ok) return unreadable(`could not read the default branch of ${ghRepo} (${meta.why})`);
  const branch = meta.value;
  const at = `${ghRepo}@${branch}`;

  const flag = await read(async () => (await repos.getBranch({ owner, repo, branch })).data.protected);
  if (!flag.ok) return unreadable(`could not read protection for ${at} (${flag.why})`);

  const rules = await read(async () => (await repos.getBranchRules({ owner, repo, branch, per_page: 100 })).data);
  const ruleChecks = rules.ok
    ? rules.value.flatMap((r) =>
        r.type === 'required_status_checks' ? (r.parameters?.required_status_checks ?? []).map((c) => c.context) : [],
      )
    : [];

  if (!flag.value) {
    if (!rules.ok) {
      return unreadable(
        `could not read protection for ${at}: rulesets returned ${rules.why} (classic branch protection is off)`,
      );
    }
    if (rules.value.length === 0) {
      return {
        name: NAME,
        ok: false,
        optional: true,
        detail: `${at} is unprotected (GitHub reports protected: false)`,
        fix: `protect ${branch} on GitHub (branch protection or a ruleset) so required checks gate merges`,
      };
    }
  }

  const classic = flag.value
    ? await read(async () => {
        try {
          const { data } = await repos.getStatusChecksProtection({ owner, repo, branch });
          return [...(data.contexts ?? []), ...(data.checks ?? []).map((c) => c.context)];
        } catch (err) {
          if (statusOf(err) === 404) return [];
          throw err;
        }
      })
    : ({ ok: true, value: [] } as const);
  const unread = [
    ...(classic.ok ? [] : [`branch protection (${classic.why})`]),
    ...(rules.ok ? [] : [`rulesets (${rules.why})`]),
  ];
  const required = [...new Set([...(classic.ok ? classic.value : []), ...ruleChecks])];
  const listed = required.length > 0 ? `required checks: ${required.join(', ')}` : 'no required checks';
  if (unread.length > 0) {
    return unreadable(
      `${at} is protected; ${listed}; could not read ${unread.join(' or ')}, so the list may be incomplete`,
    );
  }
  return { name: NAME, ok: true, detail: `${at} is protected; ${listed}` };
}
