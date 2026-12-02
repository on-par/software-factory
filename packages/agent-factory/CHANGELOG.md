# Changelog

All notable changes to `@on-par/agent-factory` are recorded here. The package is versioned separately from the `factory` packages in this monorepo.

## Unreleased

### Added

- First version of the isolated workflow runner and its `agent-factory` bin: `workflow run`, `validate`, `show` and `events`, and `--version --json`. It runs a versioned workflow (ordered agent, checks and ship steps with gates and bounded rework) against one issue or brief and streams v1 NDJSON events. It keeps red-base detection, step checkpoints with `--resume`, and project checks as ordinary command gates.
- Workflow v1 and run event v1 contracts (zod, with JSON Schema in `schemas/`), the bundled `default` and `advisor` workflows, and the `claude-cli`, `codex-cli` and `stub` harnesses. `claude-cli` passes a step's sub-agents with `--agents`.
- `--stub` for a no-cost end-to-end run, and an import-boundary check (`npm run check:boundaries` plus a lint rule) that keeps the package free of imports from the rest of the monorepo.

### Security

- Child processes no longer inherit `FACTORY_WORKFLOW_TOKEN`, `FACTORY_WORKFLOW_JSON` or `FACTORY_WORKFLOW_URL`; `GH_TOKEN` and `GITHUB_TOKEN` reach only the runner's own `git` commands.
- A `command` gate's `run` string may use only `{{repo}}`, `{{branch}}` and `{{specPath}}`; the issue, standards and failures reach the command as `AGENT_FACTORY_*` environment variables.
- Sub-agent steps run with an empty agent config directory, no setting sources, hooks off and no MCP servers, after a CLI version check, and emit a `warn` event. Sub-agents can carry a `tools` allowlist or `readOnly`.
- `--repo`, `--clone`, checkpoint fields, GitHub request parts and workflow URLs are validated before they reach `git` or the network. Template scanning and slugs run in linear time.
- Redaction covers URL credentials and the values of secret-looking environment variables; events carry no absolute local paths or raw agent CLI output.
- The boundary check also rejects local dependency sources, non-literal dynamic loads, escaping `tsconfig` fields and vitest aliases.

### Changed

- SIGTERM and SIGINT kill the child process groups first, close the open step, save the checkpoint and emit one `interrupted` `run.finished`; a second signal exits at once. Every run appends its events to an on-disk log, so `--resume` continues `seq` after `--events -` and after a hard kill.
- `run.started` carries the runner version, the workflow name and its steps; a skipped review gate gets `gate` events with verdict `skipped`.
- A run refuses to start on a `factory/` branch or over an existing branch, and returns to its starting branch when it ends clean.
- The `ci` gate pages through check runs, counts commit statuses and waits for required checks.
- Bad checkpoint, `--deadline`, `--repo` and issue fetch errors exit 2 with one line.
- The bundled workflows set budget and time limits and use exact model ids.
