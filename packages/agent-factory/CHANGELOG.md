# Changelog

All notable changes to `@on-par/agent-factory` are recorded here. The package is versioned separately from the `factory` packages in this monorepo.

## Unreleased

## 0.1.0 - 2026-12-02

First public release on npm.

### Added

- First version of the isolated workflow runner and its `agent-factory` bin: `workflow run`, `validate`, `show` and `events`, and `--version --json`. It runs a versioned workflow (ordered agent, checks and ship steps with gates and bounded rework) against one issue or brief and streams v1 NDJSON events. It keeps red-base detection, step checkpoints with `--resume`, and project checks as ordinary command gates.
- Workflow v1 and run event v1 contracts (zod, with JSON Schema in `schemas/`), the bundled `default` and `advisor` workflows, and the `claude-cli`, `codex-cli` and `stub` harnesses. `claude-cli` passes a step's sub-agents with `--agents`.
- The `claude-cli` and `codex-cli` harnesses accept the agent credentials the software-factory CLI accepts, under the same names and in the same order: `ANTHROPIC_API_KEY`, then `CLAUDE_CODE_OAUTH_TOKEN`, then a stored Claude Code login; `CODEX_API_KEY`, then a `codex login`. A run checks them before any agent starts and exits 2 with the software-factory message when nothing usable is set; `--version --json` reports each harness's credential by name.
- `--stub` for a no-cost end-to-end run, and an import-boundary check (`npm run check:boundaries` plus a lint rule) that keeps the package free of imports from the rest of the monorepo.

### Security

- Child processes no longer inherit `FACTORY_WORKFLOW_TOKEN`, `FACTORY_WORKFLOW_JSON` or `FACTORY_WORKFLOW_URL`; `GH_TOKEN` and `GITHUB_TOKEN` reach only the runner's network `git` commands (push, ls-remote, clone), and the runner's `git` runs with hooks disabled.
- A `command` gate's `run` string may use only `{{repo}}`, `{{branch}}` and `{{specPath}}`; the issue, standards and failures reach the command as `AGENT_FACTORY_*` environment variables.
- Sub-agent steps run with an empty agent config directory, no setting sources, hooks off and no MCP servers, after a CLI version check, and emit a `warn` event. Sub-agents can carry a `tools` allowlist or `readOnly`.
- `--repo`, `--clone`, checkpoint fields, GitHub request parts and workflow URLs are validated before they reach `git` or the network. Template scanning and slugs run in linear time.
- Redaction covers URL credentials and the values of secret-looking environment variables; events carry no absolute local paths or raw agent CLI output. `url` and `path` fields skip the long-key rule, so pull request URLs and relative paths are reported intact, and `GIT_AUTHOR_*` values are no longer treated as secrets.
- The exact values of `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` and `OPENAI_API_KEY` are redacted by name, and are replaced with `<secret>` in the title and body stored in `state.json`, in the work branch name and in the pull request title and body.
- Free text redacts `Authorization` values with their scheme word and 64-character hex runs; only a 40-character commit sha is kept. Names with `WEBHOOK`, or `KEY`, `PAT`, `PASS` or `DSN` as a whole word, count as secret. A `url` field gets exact-value redaction before parsing too, and the warning for a signal checkpoint that cannot be saved names only the error code.
- The boundary check also rejects local dependency sources, non-literal dynamic loads, escaping `tsconfig` fields and vitest aliases.

### Changed

- SIGTERM and SIGINT kill the child process groups first, close the open step, save the checkpoint and emit one `interrupted` `run.finished`; a second signal exits at once. Every run appends its events to an on-disk log, so `--resume` continues `seq` after `--events -` and after a hard kill.
- `run.started` carries the runner version, the workflow name and its steps; a skipped review gate gets `gate` events with verdict `skipped`.
- A run refuses to start on a `factory/` branch or over an existing branch, and returns to its starting branch when it ends clean.
- The `ci` gate pages through check runs, counts commit statuses and waits for required checks.
- Bad checkpoint, `--deadline`, `--repo` and issue fetch errors exit 2 with one line.
- The bundled workflows set budget and time limits and use exact model ids.
- `limits.maxMinutes` and `run.finished.durationMs` count active time only; the time a run spends parked between an interruption and its resume does not count. Checkpoints store the active time so far.
- `AGENT_FACTORY_*` values are capped at 100 KiB of UTF-8, and a gate command that cannot be started is not reported as failing on the base commit.
- Checkpoints accept any valid base branch name, are validated before they are written, and a failed signal checkpoint emits a `warn` log event. Resuming a `FACTORY_WORKFLOW_URL` workflow sends `FACTORY_WORKFLOW_TOKEN` again.
