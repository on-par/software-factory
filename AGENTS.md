# AGENTS.md

Software Factory is a TypeScript monorepo (npm workspaces under `packages/`) that ships GitHub issues autonomously through a boss-worker-checker pipeline: PLAN → BUILD → CHECK → SHIP. `core` is the UI-less engine, `cli` is the `factory` command, and `config` holds the typed defaults and constitutions.

## Rules

- Run `bash scripts/verify.sh --no-e2e` and get it green before every commit. Run it from the repo root. Exception: a factory BUILD under the focused handoff in `.factory/constitution.md` runs the focused commands before each commit, and CHECK runs the full gate before SHIP.
- Never lower a coverage threshold in `vitest.config.ts`. When the ratchet says coverage rose, raise the threshold in the same PR.
- Never merge past a required check that is genuinely `FAILURE` (`gh pr merge --admin` or equivalent). `main` must always be green.
- Every pull request from an outside contributor gets a human maintainer review before it is closed for any reason. Never close an outside pull request as superseded by a factory rebuild.
- If the factory rebuilds an outside contributor's change, the new pull request credits the original author with a `Co-authored-by:` trailer and links their pull request.
- Write or update the colocated `*.test.ts` next to every source change.
- Package boundaries (config ← core ← cli, zero-dependency config, published-name imports, ADR-0004 subpaths) are enforced by the `anti-slop/package-boundaries` lint rule in `npm run lint`; its messages say how to fix a finding.
- Model routing lives in `packages/config/src/defaults.ts`. Do not hard-code model lists in `core`.
- `core`'s root export is the narrow public API; see ADR-0004 and the `anti-slop/package-boundaries` rule for the `/internal` and `/testing` subpaths.
- TypeScript is strict and ESM only. Use `.js` extensions on relative imports.
- Record significant design decisions as ADRs in `docs/adr/` (see its README).
- A user- or ops-visible change adds a `## Unreleased` entry to `CHANGELOG.md` and updates the docs users read (README, `docs/status.md`, `docs/agents.md`, `docs/models.md`, `docs/ops/`) in the same PR. Never hand-edit `package.json` versions. See [docs/ops/docs-and-changelog.md](docs/ops/docs-and-changelog.md).
- Do not write comments. `anti-slop/no-comments` allows only justified lint overrides (`-- <reason>`), rule notes in `oxlint.config.ts` and toolchain directives, and `comments-baseline.json` may only shrink (ADR-0177).
- Use domain terms (lane, slot, run, park, claim, trust tier, ...) as defined in [CONTEXT.md](./CONTEXT.md).
- Core terms: lane is only the `factory:lane:<name>` queue label, slot is the numbered factoryd queue, run is one attempt on one issue.
  The map is in [ADR-0180](docs/adr/0180-lane-means-the-queue-label-slot-and-run-name-the-other-two-things.md).

## Known agent traps

- Do not "fix" the `test` script in `packages/core/package.json`. It is intentionally `"test": "vitest run"`. Tests only resolve from the repo root, where coverage is configured. Run `npm run test` there instead.

## Skills

Step-by-step procedures live in `.claude/skills/`. Read the matching `SKILL.md` before you do the task.

- `verify` — what the verify gate runs, how to read and fix each failure, coverage ratchet, integration tests.
- `merge-policy` — landing PRs, the two legitimate bypass cases, what to do when `main` is red.
- `run-evals` — stub, single-case, and full LLM-judge eval runs and baseline comparison.
