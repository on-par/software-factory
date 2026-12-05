# Coding agent setup

This guide covers installing, signing in and configuring each supported coding agent CLI
(Claude Code, Codex, OpenCode, Pi and GitHub Copilot CLI) for the factory. See [models.md](models.md) for model routing
and [harness-contract.md](harness-contract.md) for the adapter contract. To bring your own CLI,
see [Bring your own agent](#bring-your-own-agent).

## Harness matrix

| Agent                   | Harness id       | Install and auth                                                                                                | Phases                                                                                                        | Sandbox                                                                                                                                                   | Usage and cost                                                                  | Rate-limit classification                                           | CI coverage                                                                  | Status         |
| ----------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------- |
| Claude Code             | `claude-cli`     | `claude` on PATH; `/login` in `claude` or `ANTHROPIC_API_KEY`                                                   | PLAN, BUILD (`build_claude`), CHECK, review, triage                                                           | Yes, the command is wrapped in the outer sandbox                                                                                                          | Tokens, cache tokens, turns, durations and cost from the JSON result envelope   | `classifyFailure`, plus `unavailable` for a zero-token error result | Contract tests in the required `ci` check; nightly evals install Claude Code | `supported`    |
| Codex                   | `codex-cli`      | `codex` on PATH; `codex login`, `codex login --with-api-key` or `codex login --device-auth`                     | PLAN, BUILD (`build_codex`), CHECK, review, triage                                                            | Outer OS sandbox where available; Codex's own sandbox is off by default (`--sandbox danger-full-access`), `sandbox.codexSandbox: workspace-write` opts in | Tokens from `turn.completed` events; no cost field, so cost uses registry price | `classifyFailure`                                                   | Contract tests in the required `ci` check                                    | `supported`    |
| OpenCode                | `opencode`       | `opencode` on PATH; `opencode auth login`, `OPENCODE_API_KEY` optional                                          | PLAN, BUILD (`build_opencode`), CHECK, review, triage when pinned; needs `FACTORY_EXPERIMENTAL=1`             | No, the adapter does not take the sandbox request                                                                                                         | Tokens and cost summed from `step_finish` events                                | `classifyFailure`                                                   | Contract tests in the required `ci` check                                    | `experimental` |
| Pi                      | `pi`             | `pi` on PATH; provider keys such as `OPENROUTER_API_KEY` in the environment                                     | PLAN, BUILD (`build_command`, commit-only), CHECK, review, triage when pinned                                 | Yes, the command is wrapped in the outer sandbox                                                                                                          | Tokens and cost summed from assistant `message_end` events                      | Every non-clean finish is `error` for now                           | Contract tests in the required `ci` check                                    | `experimental` |
| GitHub Copilot CLI      | `copilot-cli`    | `copilot` on PATH; `COPILOT_GITHUB_TOKEN` (fine-grained `github_pat_` with Copilot Requests) or `copilot login` | PLAN, BUILD (`build_copilot`, commit-only), CHECK, review, triage when pinned; needs `FACTORY_EXPERIMENTAL=1` | Yes, the command is wrapped in the outer sandbox; `--allow-all` only under `sandbox-exec` or `firejail`, or with `sandbox.copilotAllowAll: true`          | Tokens when the CLI reports them; zero registry price, so no USD cost           | Copilot sign-in errors, then `classifyFailure`                      | Contract tests in the required `ci` check                                    | `experimental` |
| Ollama (prompt-only)    | `ollama-http`    | Ollama server running locally, no login                                                                         | PLAN, CHECK, review, triage; not BUILD (not agentic)                                                          | No, it makes no file edits                                                                                                                                | Not reported                                                                    | `classifyFailure` on the HTTP status and body                       | Contract tests in the required `ci` check                                    | `experimental` |
| Ollama (agentic)        | `ollama-agentic` | Ollama server running locally, no login                                                                         | BUILD plus the other phases (agentic)                                                                         | No                                                                                                                                                        | Not reported                                                                    | `classifyFailure`                                                   | Contract tests in the required `ci` check                                    | `experimental` |
| Declared custom harness | `command`        | Your CLI on PATH, declared under `harnesses:` with an optional `probe`                                          | PLAN, CHECK, review, triage; BUILD (`build_command`) only when declared `agentic: true`                       | Yes, the command is wrapped in the outer sandbox                                                                                                          | `usage: jsonl` or none                                                          | Declared `errorPatterns`, then `classifyFailure`                    | Contract tests in the required `ci` check                                    | `supported`    |

`ollama-command-agent` is a retired alias. Models that name it, or set `codex: true` with `provider: ollama` and no `harness`, run on `ollama-agentic`, and the router logs a one-time warning (#3445).

## Choosing and routing agents

Models whose CLI is not installed are skipped. On a machine with one CLI, every phase runs on that CLI's
models and PLAN picks its build route. With several CLIs, pin a phase in `.factory/config.yaml`
(`models.pins.plan`, `build`, `checker`, `triage`), set `route`, or reorder `tiers`.
`factory triage --model <id>` picks the triage model for one run. See [models.md](models.md).

The `feedback_triage` role is a tool-less JSON call on the `triage_cheap` tier. A feedback round (`factory respond <pr>`
or a queued review rework) uses it to sort each unhandled trusted PR comment into actionable, question or
out-of-scope, and to flag feedback that changes the spec so PLAN runs again (#3910).

## Claude Code

### Install and log in

Install the CLI, for example `npm install -g @anthropic-ai/claude-code`. Then run `claude` and complete
`/login` to use your Claude subscription, or set `ANTHROPIC_API_KEY` to use API billing, which suits
automation and CI.

On macOS, an unattended service (LaunchAgent) that uses a subscription login needs login-keychain access: see
[the optional recipe](runbooks/macos-keychain-launchagent.md). An API key or a non-macOS host does not need it.

### Minimal `.factory/config.yaml`

```yaml
version: 2
models:
  pins:
    plan: claude-sonnet-5
    build: claude-sonnet-5
    checker: claude-sonnet-5
    triage: claude-sonnet-5
route: claude
```

### Verify with `factory doctor`

Run `factory doctor` in the repo. Look for a `coding agent` line showing `claude` found, plus
the `Claude Code` section with `claude installed` (it shows the CLI version), and `claude signed in` (local login evidence only, no model call; run `factory doctor --probe-inference` to also send one real `claude -p` prompt).

Version tested: 2.1.296 (Claude Code)

## Codex

### Install and log in

On Linux, install `firejail` first (for example `sudo apt install firejail`). It is the OS sandbox the factory
wraps agent runs in. Without it, Codex still runs with `--sandbox danger-full-access` by default; set
`sandbox.codexSandbox: workspace-write` to opt in to its `--sandbox workspace-write` sandbox.

Install the CLI, for example `npm install -g @openai/codex`, and sign in once:

- `codex login` signs in with ChatGPT and uses your Plus or Pro plan, with no API key. Runs count toward your
  plan limits; manage them in ChatGPT settings.
- `codex login --with-api-key` uses API billing instead, which suits automation and CI.
- `codex login --device-auth` signs in on a headless machine.

### Minimal `.factory/config.yaml`

```yaml
version: 2
models:
  pins:
    plan: gpt-5.6-terra-high
    build: gpt-5.6-terra-medium
route: codex
```

### Verify with `factory doctor`

Run `factory doctor` in the repo. Look for the `Codex` section with `codex installed` (it shows the CLI
version), and the `codex signed in` line (it names the sign-in method). The `codex installed` line also says whether sandboxed builds are available. It also says that Codex runs without its own sandbox (`--sandbox danger-full-access`) unless `sandbox.codexSandbox: workspace-write` is set. Without an OS sandbox runtime it reports the preflight result and how to opt in to Codex's workspace-write sandbox.

### Codex sandbox mode and full access

By default (`sandbox.codexSandbox` unset or `danger-full-access`) Codex runs with
`--sandbox danger-full-access -c approval_policy=never`, the same containment Claude runs under; the OS
sandbox still wraps it where available. Set `sandbox.codexSandbox: workspace-write` in
`.factory/config.yaml` to keep Codex's own sandbox with the network allowlist and writable roots.

`sandbox.codexFullAccessTasks` only matters under `workspace-write`: tasks listed there still get
`--sandbox danger-full-access`, logged once per task. `FACTORY_CODEX_FULL_ACCESS=1` alone cannot grant full
access: an unlisted task stays in `--sandbox workspace-write`, and the refusal is logged. Under the default both
settings have no effect and the run logs that once.

Version tested: codex-cli 0.155.1

## OpenCode

### Install and log in

Install OpenCode following [opencode.ai](https://opencode.ai), then run `opencode auth login`.
`OPENCODE_API_KEY` is an optional override. OpenCode models are experimental, so set
`FACTORY_EXPERIMENTAL=1` in the factory's environment.

### Minimal `.factory/config.yaml`

```yaml
version: 2
models:
  pins:
    plan: opencode-deepseek-v4-flash
    build: opencode-deepseek-v4-flash
    checker: opencode-deepseek-v4-flash
    triage: opencode-deepseek-v4-flash
route: opencode
```

### Effort

`models.efforts` for an OpenCode model is passed as `--variant <effort>` on OpenCode 1.x, and as
`--model '<provider/model>#<effort>'` on 2.x. The factory reads `opencode --version` once per
harness instance (for every OpenCode run, not only when an effort is set); when the version is unknown it uses the 1.x form. On 2.x a model with no `providerModel`
runs without effort.

### Isolation

On OpenCode 2.x the factory passes `--standalone` to `opencode run`, so each run starts a private
server and never attaches to the shared per-user background server. On 1.x, or when the version is
unknown, the flag is omitted.

### Verify with `factory doctor`

Run `factory doctor` in the repo. The `coding agent` line lists `opencode`, and the `OpenCode` section
shows `opencode installed` and `opencode signed in`. `factory models --doctor` probes OpenCode reachability.

Supported OpenCode versions are `>=1.18.0 <2.3.0`. Doctor warns, without failing, when the installed
version is outside that range. OpenCode 1.x is the npm line: install the tested version with
`npm install -g opencode-ai@1.18.28`. OpenCode 2.x ships outside npm (Homebrew or the installer), runs
through the v2 flag path (`--standalone`, `#<effort>`), and is tested at 2.2.5.

Version tested: 1.18.28

## Pi

### Install and log in

Install the CLI with `npm install -g @earendil-works/pi-coding-agent`. Then run `pi` and complete
`/login <provider>`, or export the provider key, for example `OPENROUTER_API_KEY`. Pi models are
experimental, so set `FACTORY_EXPERIMENTAL=1` in the factory's environment.

### Minimal `.factory/config.yaml`

```yaml
version: 2
models:
  pins:
    plan: pi-openrouter-deepseek-v4-flash
    build: pi-openrouter-deepseek-v4-flash
    checker: pi-openrouter-deepseek-v4-flash
    triage: pi-openrouter-deepseek-v4-flash
route: pi
```

### Verify with `factory doctor`

Run `factory doctor` in the repo. The `coding agent` line lists `pi`, and the Pi section shows
`pi installed` and `pi signed in`. Sign-in evidence is `OPENROUTER_API_KEY`, `OPENCODE_API_KEY` or
`AZURE_OPENAI_API_KEY` in the environment. `factory models --doctor` runs
`pi auth check --model <providerModel> --no-refresh` for each pinned Pi model (exit 0 is ready, 1 is
not ready, 2 is invalid).

## GitHub Copilot CLI

Experimental: not yet proven on a live run.

### Install and log in

Install the CLI with `npm install -g @github/copilot`. You need a GitHub Copilot plan that allows
Copilot CLI. Create a fine-grained personal access token (`github_pat_`) that your personal account
owns, give it the **Copilot Requests** permission, and export it as `COPILOT_GITHUB_TOKEN` in the
factory's environment. Copilot CLI does not accept classic tokens (`ghp_`). On a workstation, a
stored `copilot login` also works, but `factory doctor` cannot check it. Copilot models are
experimental, so set `FACTORY_EXPERIMENTAL=1` in the factory's environment.

The factory passes exactly one GitHub credential to the Copilot child process:
`COPILOT_GITHUB_TOKEN`, read from the factory's own environment. It removes `GITHUB_TOKEN`,
`GH_TOKEN` and every other GitHub credential from that child, and it ignores a
`COPILOT_GITHUB_TOKEN` set in a run's environment. Claude Code, Codex, OpenCode and Pi never receive
`COPILOT_GITHUB_TOKEN`. The factory also passes `--secret-env-vars=COPILOT_GITHUB_TOKEN`, so Copilot
removes the value from its shell and MCP environments and masks it in some of its output.

### Minimal `.factory/config.yaml`

```yaml
version: 2
models:
  pins:
    plan: copilot-default
    build: copilot-default
    checker: copilot-default
    triage: copilot-default
route: copilot
```

`copilot-default` sends no `--model`, so Copilot CLI uses its own default model. See
[models.md](models.md#github-copilot-cli-model).

### Tool approval and containment

The factory runs `copilot --output-format json --stream off --no-ask-user --no-auto-update
--disable-builtin-mcps --secret-env-vars=COPILOT_GITHUB_TOKEN` in the worktree, with the prompt on
stdin from a temporary file. The prompt never appears in the command line. It removes
`COPILOT_ALLOW_ALL`, `COPILOT_ASSISTED_APPROVAL`, `GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS`,
`GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP` and `GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS` from the child
environment, so a repository's hooks, workspace MCP servers and extensions do not load and no
environment variable can grant tool approval. It never passes `--trust-folder`, so the worktree's
hooks, workspace MCP servers and repository plugin settings stay untrusted. The factory does not override Copilot's own configuration, so approvals you saved
(`~/.copilot/permissions-config.json`, `allowedUrls` in `settings.json`), user-level hooks, trusted
folders and a `COPILOT_HOME` that points at them still apply; start an isolated runtime from a fresh
Copilot home.

`--allow-all` gives Copilot every tool, path and URL permission. The factory passes it only when one
of these is true:

- The `sandbox-exec` (macOS) or `firejail` (Linux) OS sandbox wraps the run. `docker-sandbox` and
  `none` do not count, because neither wraps the command.
- The repo config sets `sandbox.copilotAllowAll: true`. This grants all tool permissions, so set it
  only inside an isolated runtime such as a disposable one-job container. No environment variable can
  grant it.

Otherwise Copilot runs without `--allow-all`. Tool calls that need approval are then denied, because
nobody can answer an approval prompt in a non-interactive run, so BUILD usually cannot edit files. The
run logs the decision and its reason once per task, for example
`copilot: no --allow-all for task build_copilot (the OS sandbox is off); tool calls that need approval are denied`.
Copilot passes a denial back to the agent, so it can try another way. If the run still ends with a
non-empty final message and exit 0, the result stands, CHECK judges the work, and the run logs one
line such as `copilot: 1 tool call was denied without containment for task build_copilot; the final message stands and CHECK judges the work`.
If the final message is empty, the failure is `permission_denied` and its message names the
containment that was missing.

Under the OS sandbox, `~/.copilot` is writable. Under the default `sandbox.network.mode: enforce`, a configured Copilot
harness adds its API hosts and `api.github.com` (its entitlement check) to the allowlist; see [egress](egress.md).

### Verify with `factory doctor`

Run `factory doctor` in the repo. The `coding agent` line lists `copilot`, and the GitHub Copilot CLI
section shows `copilot installed` (with the CLI version) and `copilot signed in`. Sign-in evidence is
`COPILOT_GITHUB_TOKEN` in the environment. Doctor makes no model call.

### Known gaps

- The JSON event parser and its test fixtures are synthetic, unverified against a live run. They are
  built from GitHub's documented Copilot CLI 1.0.114 session event types (`assistant.message`,
  `assistant.usage`, `tool.execution_start`, `tool.execution_complete`, `permission.completed`,
  `session.error`) and its CLI reference. The final `result` record is not in those types; the
  parser reads its `exitCode` at the top level or under `data`. A live capture will replace the
  fixtures.
- The factory treats `AGENTS.md` as auto-loaded by Copilot and leaves it out of the BUILD prompt.
  Copilot CLI documents that it loads custom instructions from `AGENTS.md`, but not whether it does
  so in a folder that is not trusted, which is how the factory runs it. This is unverified.
- Effort is not passed. Session resume and sign-in helpers are not supported.
- Copilot is not in any default tier. Pin it, as in [Recipe: Copilot-only](#recipe-copilot-only).

Version tested: none yet (flags checked against GitHub Copilot CLI 1.0.114 help)

## Running in the current checkout

On a disposable, one-job container the clone is already the isolation boundary. `factory run-issue <N> --in-place` (or `FACTORY_WORKSPACE=in-place`) runs plan, build, check and ship in the current checkout on the normal factory branch, with no second worktree and no second install. It refuses to start, before PLAN, unless the checkout is clean and on the default branch at the fetched `origin/<default>` tip; the refusal names each dirty file with its git status code (for example `M README.md, ?? new.txt`). The size gate is off in place, and `--base-branch` and `--stack` are refused. Worktree mode stays the default. A host whose disk does not survive the run adds `--json` (the final result as one `schemaVersion 4` object on the last stdout line, progress on stderr; schema in `packages/cli/schemas/run-result.schema.json`; a run stopped by `FACTORY_RUN_DEADLINE_AT` or SIGTERM reports `outcome: "budget_exhausted"` with a `handoff` of what is left, after pushing its work to `wip/<branch>`) and `--export <dir>` (the run's state file, events and cost records, written on every exit path); both also work on `run-brief` and `ship`, for one run only.

## Scoped verification

A repo that opts in with `tests.affected` iterates on a focused path. BUILD and CHECK rework rounds run the affected tests, plus `tests.affected.typecheck` (for example `npx tsc -b --incremental`) in place of the full compile, and lint on the changed files; the BUILD prompt no longer asks for a second full suite. When a focused round passes, CHECK runs one full compile and one full test pass before SHIP, so exactly one independent full gate remains. Each round logs a `verify_scope` line with the exact commands and whether the full gate is still pending. Falls back to the full commands when the change set is unknown, a trigger file changed, or no `typecheck` is declared; nothing is inferred. `tests.affected.buildVerify: full` keeps full verification in BUILD and every rework round for repos that demand it.

When a repo sets `tests.affected.buildVerify: focused` explicitly, the BUILD prompt also says the focused commands satisfy a generic "run the full verify before every commit" rule in the repo's `CLAUDE.md` or `AGENTS.md`, so BUILD does not run the full gate once per commit. A frozen spec that demands full BUILD verification still wins, and CHECK still runs one full gate before SHIP. When `buildVerify` is unset, the BUILD wording does not change.

`tests.affected.fullGate: ci` moves the full gate off CHECK and onto the PR's required checks. CHECK runs only the focused set (affected tests, the focused typecheck, lint on the changed files) in round 0 and every rework round, logs `full gate: ci (required checks)` in `verify_scope`, and skips the full gate before SHIP; a failing required check goes through the existing CI rework loop. A trigger file or an unknown change set still runs the full suite in CHECK. When the base-health lookup finds no code-health checks on the base branch (no required checks, no `baseHealth.checks`, no push CI workflow) or cannot run, CHECK logs `fullGate ci refused: no required checks on the base branch; running the full gate in CHECK` once and behaves as `check`, the default.

## Repairing a red base

No base-health check runs before PLAN. Every run enters PLAN, and CHECK runs the full verify once and is the only test gate. A failing test, including one already red on `main`, goes back to BUILD until CHECK is green; it is never waived against a base baseline.

- `FACTORY_BASE_HEALTH_REPAIR=1` is deprecated. `factory run-issue` only prints a warning and carries on; the flag will be removed once callers migrate.
- Non-test checkers (compile, lint, custom checkers) that also fail on the base can still release the run as an environment failure at CHECK.
- No permission, gate or merge rule is relaxed.

## Recipes

Each recipe is a complete, minimal `.factory/config.yaml`. Copy it to the repo, then run `factory doctor`.
The `Version tested:` line names the CLI versions the recipe was checked with. CI loads every recipe
and fails if it stops parsing or pins an unknown model.

### Recipe: Claude-only

Use this when Claude Code is the only agent you have. The pins and `providers` switches keep every tier on Claude.

```yaml
version: 2
models:
  pins:
    plan: claude-sonnet-5
    build: claude-sonnet-5
    checker: claude-sonnet-5
    triage: claude-sonnet-5
route: claude
providers:
  openai: false
  ollama: false
```

Version tested: 2.1.296 (Claude Code)

### Recipe: Codex-only

Use this when Codex is the only agent you have. Triage runs the pinned `triage` model, so on a
Codex-only host it runs through Codex and does not need `claude`.

```yaml
version: 2
models:
  pins:
    plan: gpt-5.6-terra-high
    build: gpt-5.6-terra-medium
    checker: gpt-5.6-luna-high
    triage: gpt-5.6-luna-high
route: codex
providers:
  anthropic: false
  ollama: false
```

Version tested: codex-cli 0.155.1

### Recipe: OpenCode Go-only

Use this with an OpenCode Go subscription (the pinned model is served as `opencode-go/deepseek-v4.1-flash`).
Set `FACTORY_EXPERIMENTAL=1` in the factory's environment and sign in with `opencode auth login`, or set `OPENCODE_API_KEY`.
Do not switch off every provider: that empties the boss tier and the config fails to load. The pins keep it OpenCode-only.

```yaml
version: 2
models:
  pins:
    plan: opencode-deepseek-v4-flash
    build: opencode-deepseek-v4-flash
    checker: opencode-deepseek-v4-flash
    triage: opencode-deepseek-v4-flash
route: opencode
```

Version tested: 1.18.28

### Recipe: OpenCode Go — DeepSeek V4 Pro boss + V4 Flash worker/checker

Put DeepSeek V4 Pro on PLAN (the boss tier) and the cheaper V4 Flash on BUILD and CHECK (worker/checker) when plan quality and bulk-work cost both matter. Pro has a lower Go monthly quota, so keep it on the boss phase only.

```yaml
version: 2
models:
  pins:
    plan: opencode-deepseek-v4-pro
    build: opencode-deepseek-v4-flash
    checker: opencode-deepseek-v4-flash
    triage: opencode-deepseek-v4-flash
route: opencode
```

Version tested: 1.18.28

### Recipe: DeepSeek on Pi through OpenRouter

DeepSeek runs on Pi only through OpenRouter, never the native `deepseek/` provider or `DEEPSEEK_API_KEY`
(ADR-0163 refuses both, and the harness removes `DEEPSEEK_API_KEY` from Pi's environment).

1. Create an OpenRouter API key with zero data retention (ZDR) enforced, by guardrail or account setting.
2. Export it: `export OPENROUTER_API_KEY=...`, and set `FACTORY_EXPERIMENTAL=1`.
3. Check the key: `pi auth check --model openrouter/deepseek/deepseek-v4.1-flash --no-refresh` must print `ready`.
4. Pin the model in `.factory/config.yaml`:

```yaml
version: 2
models:
  pins:
    plan: pi-openrouter-deepseek-v4-flash
    build: pi-openrouter-deepseek-v4-flash
    checker: pi-openrouter-deepseek-v4-flash
    triage: pi-openrouter-deepseek-v4-flash
route: pi
```

5. Run `factory doctor`, then `factory models --doctor`.

Why `--no-approve` is forced: the factory runs Pi non-interactively in an untrusted worktree, so it always
passes `--no-approve` (with `--no-extensions`, `--no-skills`, `--no-prompt-templates` and `--no-mcp`). Pi never
loads or approves repo-local `.pi/` config, extensions, skills or MCP servers that a PR could plant.

Version tested: Pi 0.1.0 (recorded shim; real-run behavior unverified)

### Recipe: Local Ollama

Use this to run on local models only. Set `FACTORY_EXPERIMENTAL=1`, start the server with `ollama serve`, and
`ollama pull` each model (`qwen2.5-coder:14b`, `qwen3.5:9b`). BUILD uses the `ollama-agentic` harness, which
is codex-eligible, so the route is `codex`.

```yaml
version: 2
models:
  pins:
    plan: qwen2.5-coder:14b
    build: codex-ollama-qwen3.5:9b
    checker: qwen3.5:9b
    triage: qwen2.5-coder:14b
route: codex
```

Version tested: ollama (version not recorded: `ollama --version` was not available on the build host; run it and compare)

### Recipe: Mixed

Use this to put each phase on the agent that suits it: Claude plans and triages, Codex builds, and a local Ollama model checks.

```yaml
version: 2
models:
  pins:
    plan: claude-sonnet-5
    build: gpt-5.6-terra-medium
    checker: qwen3.5:9b
    triage: claude-sonnet-5
route: codex
```

Version tested: 2.1.296 (Claude Code), codex-cli 0.155.1, ollama (version not recorded, see the local Ollama recipe)

### Recipe: Copilot-only

Use this when GitHub Copilot CLI is the only agent you have. Set `COPILOT_GITHUB_TOKEN` and
`FACTORY_EXPERIMENTAL=1`. The pins cover PLAN, BUILD, the checkers and triage (including the
readiness judge). The `boss` and `worker` tier overrides cover the roles that read those tiers, such
as the stuck-run steward.

```yaml
version: 2
models:
  pins:
    plan: copilot-default
    build: copilot-default
    checker: copilot-default
    triage: copilot-default
tiers:
  boss: [copilot-default]
  worker: [copilot-default]
route: copilot
```

Version tested: none yet (flags checked against GitHub Copilot CLI 1.0.114 help)

## Bring your own agent

Any CLI that reads a prompt and edits the worktree can run through the built-in `command` harness. No code
change is needed: you declare the command, point a model at it, pin the model and check it. The field
reference is "Declaring a custom harness" in [models.md](models.md). The contract is in
[harness-contract.md](harness-contract.md).

### 1. Declare the harness and a model

Put the harness, a model on it and the pins in one `.factory/config.yaml`:

```yaml
version: 2
harnesses:
  my-agent:
    command: ./scripts/my-agent.sh
    prompt: stdin
    output: jsonl-last-message
    agentic: true
    usage: none
    errorPatterns:
      rate_limit: '429|rate limit'
    probe: my-agent --version
models:
  registry:
    my-agent-model:
      provider: custom
      harness: my-agent
      tier: worker
      costPerMtokInput: 0
      costPerMtokOutput: 0
      contextWindow: 200000
      capabilities: [implementation]
      envKey: null
  pins:
    plan: my-agent-model
    build: my-agent-model
    checker: my-agent-model
```

Leave `route` unset; the factory derives `command` from the build pin.

The command can be a small wrapper that reads the prompt on stdin, runs the agent in the worktree (the
working directory) and prints one JSON line per message. For example, `scripts/my-agent.sh`:

```bash
#!/usr/bin/env bash
# Read the prompt on stdin, run the agent in the worktree (cwd), print one JSON line per message.
set -euo pipefail
prompt=$(cat)
reply=$(my-agent --non-interactive "$prompt")
jq -cn --arg text "$reply" '{type: "message", text: $text}'
```

With `output: jsonl-last-message` the factory returns the text of the last JSON line that carries `text`,
`result`, `message` or `content`, so progress lines before it are ignored.

### 2. Pin plan, build and checker

The `pins` in the block above send PLAN, BUILD and CHECK to your model. BUILD needs `agentic: true`; a
non-agentic build pin is refused when config loads. BUILD runs the `build_command` task and leaves commits
only. SHIP publishes.

### 3. Run `factory doctor`

`factory doctor` runs the `probe` command and reports the harness as available, unavailable or unverified.
It counts an agentic declared harness as the coding agent when the first word of `command` is on PATH.

### 4. Run `factory harness check my-agent`

`factory harness check my-agent` runs the contract scenarios against your declared CLI and reports pass or
fail per scenario. See [Testing a harness](harness-contract.md#testing-a-harness).

### 5. Run `factory run`

Start the factory with `factory run`. PLAN, BUILD and CHECK use the pinned model on your harness.

### Request support instead

If you would rather have the factory ship the adapter, open a
[Request support for a coding agent](https://github.com/on-par/software-factory/issues/new?template=agent-support.yml)
issue. The form is defined in [`.github/ISSUE_TEMPLATE/agent-support.yml`](../.github/ISSUE_TEMPLATE/agent-support.yml).
