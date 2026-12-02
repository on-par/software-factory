# ADR-0001: An isolated package runs a workflow as versioned data

- Status: Accepted
- Date: 2026-12-01
- Scope: `packages/agent-factory` only. The monorepo's ADRs in `docs/adr/` govern the `factory` packages; this package keeps its own decision log because it shares no code with them.

## Context

The `factory` plan, build, check and ship loop is code. Changing the order of steps, the model a step uses, or the checks that gate a step means changing the engine, and every variation (an advisor plan, a delegated implementer, a project-specific visual check) grows that code. Operators who run agents in their own container runtime want to choose a workflow per run without forking the engine, and want a stable, versioned event stream they can consume.

A first attempt added the runner inside the existing `contracts`, `config`, `core` and `cli` packages behind a feature flag. That couples the new runner to the release line and coverage gates of the legacy packages, and makes it hard to evolve either one without touching the other.

## Decision

1. **A new package, isolated by rule.** The runner lives in `@on-par/agent-factory` with its own `agent-factory` bin, test config, coverage thresholds and CI job. It may not import any other package of this monorepo. Code it needs (the agent CLI adapters, command detection, secret redaction, untrusted-input wrapping, push and CI watch) is copied in and trimmed, not imported. Two checks enforce this: the `no-restricted-imports` rule in the package's `.oxlintrc.json` (applied by the monorepo's own `npm run lint` too), and `scripts/check-boundaries.ts`, which also rejects escaping relative imports; `import()` and `require()` calls whose argument is not a plain string literal; module factories and `import.meta.resolve`; monorepo packages in `package.json` and dependency values that point at local or monorepo sources (`file:`, `link:`, `workspace:`, `npm:@on-par/`, paths); `tsconfig` `extends` that is not relative or leaves the package, and `references`, `baseUrl`, `paths`, `rootDirs`, `typeRoots`, `include` and `files` that leave it; and `alias` entries in the vitest config. The legacy packages, the `factory` bin and their release pipeline are unchanged.
2. **A workflow is data with a versioned contract.** `src/contracts/workflow.ts` owns the workflow v1 schema and `src/contracts/run-events.ts` the run event v1 envelope; both are checked in as JSON Schema under `schemas/`. A workflow is 1 to 12 ordered steps of kind `agent`, `checks` or `ship`, with gates (`command`, `review`, `file`, `diff`, `ci`) and an optional `onFail` that re-runs an earlier agent step up to `maxRounds` times. Unknown keys are rejected. There are no env, secret, argv, condition or parallel fields: a workflow cannot carry credentials or branch.
3. **The runner is thin and strictly serial.** One step at a time, one event writer, no DAG.
4. **Three behaviours carry over from the legacy loop.**
   - Red-base detection: a `command` gate that fails in a step's first attempt is re-run on the base commit in a temporary worktree; if it fails there too, the run ends `blocked` (kind `base-red`) instead of spending rework rounds on a problem the change did not cause.
   - Checkpoints with resume: after every successful step, and on SIGTERM or SIGINT, the runner snapshots the working tree into `refs/factory/wip/<run>` without touching the index or HEAD, writes a state file, and emits `checkpoint`. `--resume <state>` restores the snapshot and continues after the recorded step, with `seq` continuing past the last event in the stream.
   - Visual proof and any other project check are ordinary `command` gates. There is no special visual-proof code path.
5. **Events are a contract, not a log.** `seq` is gapless from 1. `run.started` is first and exactly one terminal `run.finished` is last; a resumed segment starts with a `run.started` that records `resumedFrom`. Events carry redacted summaries only, never prompt text or raw tool output.
6. **Sources are explicit.** `--workflow` (name, path or https URL), then `FACTORY_WORKFLOW_JSON`, then `FACTORY_WORKFLOW_URL` with bearer `FACTORY_WORKFLOW_TOKEN`, then `$XDG_CONFIG_HOME/factory/workflows/default.yaml`, then the bundled default. The runner never reads a workflow from the target repository implicitly, and a workflow from an env var or URL cannot reference prompt files.
7. **Sub-agents go through the agent CLI's own option.** For `claude-cli`, an agent step's `subagents` are passed inline with `--agents`, with an optional per-sub-agent `tools` allowlist or `readOnly` flag. Claude Code drops `--agents` under `--safe-mode`, so such a step runs instead with an empty per-step `CLAUDE_CONFIG_DIR`, `--setting-sources ''`, hooks disabled through `--settings` and `--strict-mcp-config`, after a check that the CLI is 2.1.327 or later. The runner emits a `warn` log event for such a step. Sub-agents on a harness without support are rejected at validation.
8. **Children do not inherit the runner's secrets.** `FACTORY_WORKFLOW_TOKEN`, `FACTORY_WORKFLOW_JSON` and `FACTORY_WORKFLOW_URL` are removed from every child process. `GH_TOKEN` and `GITHUB_TOKEN` reach only the runner's network `git` commands (push, ls-remote and the initial clone), never local `git` commands, agent CLIs or `command` gates, and the runner's `git` runs with hooks disabled. This narrows the token's reach but does not make it unreachable: an agent can edit `.git/config`, which the network commands read. Operators should use a short-lived, repository-scoped token.
9. **A stub mode makes the whole path testable for free.** `--stub` swaps every agent for a deterministic stub, skips the push and fakes the GitHub calls, so CI and operators can check an install end to end without model calls.

## Event names

The event contract uses these names. They are recorded here so a consumer written against a different draft can map them:

- A step's result is `step.finished.data.ok` (a boolean), with `failure {kind, message, resetAt?}` when it is false. There is no step status enum.
- Gate verdicts are `pass`, `fail`, `blocked` (the gate also fails on the base commit) and `skipped` (a review gate after an earlier failure).
- A usage or rate limit from an agent CLI is the step failure kind `rate-limit`, with `resetAt` when the CLI reports one. The run ends `failed` with kind `provider`.
- An interrupted step ends with `step.finished` failure kind `signal`; the run ends `interrupted` with kind `signal`.
- `run.started` carries `runner.version`, the workflow `name` and the ordered `steps` with their kinds.

## Consequences

- A new workflow is a YAML file, checked with `agent-factory workflow validate`, with no engine change.
- Copied code can drift from its origin in the legacy packages. That is accepted: the copies are small, owned here, and the legacy packages are expected to stay on their current line.
- The monorepo-wide duplication gate counts clones across packages, so copies are adapted rather than pasted verbatim.
- A step with sub-agents runs without safe mode. Settings files, project skills, hooks, MCP servers and the user config directory stay off, but the step keeps every built-in tool, and Claude Code may still read the checkout's `CLAUDE.md`. Operators who need more isolation should not declare sub-agents, or should run inside a disposable container.
- Sub-agent steps need the agent CLI's credential in the environment, because the empty config directory has no saved login.
- The package has no sandbox of its own yet; it relies on the container it runs in for isolation.
