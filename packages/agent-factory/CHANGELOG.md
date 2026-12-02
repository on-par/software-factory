# Changelog

All notable changes to `@on-par/agent-factory` are recorded here. The package is versioned separately from the `factory` packages in this monorepo.

## Unreleased

### Added

- First version of the isolated workflow runner and its `agent-factory` bin: `workflow run`, `validate`, `show` and `events`, and `--version --json`. It runs a versioned workflow (ordered agent, checks and ship steps with gates and bounded rework) against one issue or brief and streams v1 NDJSON events. It keeps red-base detection, step checkpoints with `--resume`, and project checks as ordinary command gates.
- Workflow v1 and run event v1 contracts (zod, with JSON Schema in `schemas/`), the bundled `default` and `advisor` workflows, and the `claude-cli`, `codex-cli` and `stub` harnesses. `claude-cli` passes a step's sub-agents with `--agents`.
- `--stub` for a no-cost end-to-end run, and an import-boundary check (`npm run check:boundaries` plus a lint rule) that keeps the package free of imports from the rest of the monorepo.
