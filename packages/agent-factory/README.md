# @on-par/agent-factory

An isolated workflow runner. It runs a workflow, an ordered list of agent, checks and ship steps written as YAML, against one repository for one issue or brief, and streams versioned NDJSON events while it works.

It is a separate package from the `factory` CLI in this monorepo and imports none of its code. The bin is `agent-factory`.

```sh
agent-factory workflow validate default
agent-factory workflow run --brief brief.md --events run.ndjson
agent-factory workflow run --stub --brief brief.md --events run.ndjson
agent-factory workflow events run.ndjson
```

- [docs/workflows.md](docs/workflows.md): commands, the workflow schema, the event contract, where workflows come from, and running in a container.
- [docs/adr/](docs/adr/): design decisions for this package.
- [workflows/](workflows/): the bundled `default` and `advisor` workflows and their prompts.
- [schemas/](schemas/): JSON Schema for workflow v1 and run event v1.

## Development

Run from the repository root:

```sh
npm run verify --workspace @on-par/agent-factory
```

That runs the import-boundary check, lint, typecheck, the tests with this package's coverage thresholds, the build, and `scripts/smoke.sh` (validates both bundled workflows and makes a stub run on a fixture repository). The package is published to npm and versioned on its own, separately from the `factory` packages.
