# Workflows

A workflow is an ordered list of steps, written as data, that `agent-factory` runs against one repository for one issue or brief. The runner streams versioned events while it works. It lives in its own package, `@on-par/agent-factory`, with its own `agent-factory` bin, and shares no code with the `factory` packages in this monorepo. See [ADR-0001](adr/0001-an-isolated-package-runs-a-workflow-as-versioned-data.md).

## Commands

```sh
agent-factory workflow validate default
agent-factory workflow validate path/to/workflow.yaml
agent-factory workflow show advisor
agent-factory workflow run --issue 42
agent-factory workflow run --brief brief.md --workflow advisor --events -
agent-factory workflow run --repo owner/name --clone ./work --issue 42 --events run.ndjson
agent-factory workflow run --resume .factory/run/<run>/state.json
agent-factory workflow run --stub --brief brief.md --events run.ndjson
agent-factory workflow events run.ndjson
agent-factory --version --json
```

- `run` takes exactly one of `--issue <n>` or `--brief <file>`. `--repo` defaults to the `origin` remote. `--clone <dir>` clones `--repo` first.
- `--events -` writes NDJSON events to stdout and human progress to stderr. Every run also appends its events to an on-disk log: the `--events <path>` file, or `.factory/run/<run>/events.ndjson` when `--events` is `-` or absent. `--resume` reads that log, so `seq` continues without gaps or duplicates even when the first run streamed to stdout or was killed outright.
- `--deadline` takes an ISO-8601 time, epoch milliseconds, or a number of milliseconds from now.
- `--state-dir` moves the checkpoint state file.
- `--stub` is a no-cost smoke run: every agent is a deterministic stub, nothing is pushed and no GitHub API is called. The run still commits to its local branch, so it exercises the whole event stream on a real checkout.
- `validate` takes a file path or a workflow name (looked up like `--workflow`).
- Exit codes: `0` for `pr-open` or `completed`, `1` for any other outcome, `2` for an invalid workflow or invalid flags.
- `events <file>` checks a stream against the event schema and the ordering rules below.
- `--version --json` prints `{"version": "...", "contracts": {"workflow": [1], "events": [1]}, "harnesses": {...}}`. `harnesses` reports each agent harness as `{"ready": true, "credential": "<name>"}` or `{"ready": false, "problem": "<message>"}`, using the rules in [agent credentials](#agent-credentials). It names a credential and never prints its value.

A run works on a new branch, `factory/<issue>-<slug>` or `factory/brief-<slug>`, created from the checkout's `HEAD`. The checkout must be clean. Run scratch (the spec, the state file and the default event file) lives in `.factory/run/`, which the run adds to `.git/info/exclude`. The run commits only to its own branch.

- A run refuses to start when `HEAD` is already on a `factory/` branch: check out the base branch first, or resume that run.
- A run refuses to start when its branch already exists. It never resets an existing branch. Delete the branch, or resume its run.
- When the run ends (any outcome except `interrupted`) with a clean working tree, the runner checks out the branch or commit it started from. When uncommitted changes are left, it stays on the work branch so the changes stay with it.

GitHub access comes from `GH_TOKEN` (or `GITHUB_TOKEN`). The agent CLIs use their own credentials, described next.

## Agent credentials

The runner accepts the same agent credentials as the software-factory CLI, under the same names and in the same order. If software-factory already runs on a machine, the runner needs nothing more there.

| Harness      | Accepted credentials, first match wins                                                                                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-cli` | `ANTHROPIC_API_KEY`, then `CLAUDE_CODE_OAUTH_TOKEN` (the token `claude setup-token` prints), then a stored Claude Code login: the macOS keychain entry, or `.credentials.json` in `CLAUDE_CONFIG_DIR` or `~/.claude` |
| `codex-cli`  | `CODEX_API_KEY`, then a Codex login that `codex login status` accepts, including an API key saved with `codex login --with-api-key`                                                                                  |

- A blank value counts as not set. A stored login whose saved session has expired and cannot be refreshed does not count.
- The runner passes these variables to the agent CLI unchanged. It does not choose one or remove the others. When both Claude variables are set, the runner reports `ANTHROPIC_API_KEY` as the credential in use, as software-factory does.
- `OPENAI_API_KEY` alone does not make `codex-cli` ready, as in software-factory. Save the key with `codex login --with-api-key`, or set `CODEX_API_KEY`.
- A step with sub-agents runs Claude Code with an empty config directory (see [sub-agents](#sub-agents)), so a stored login does not work there. Set `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`.

Before a run starts, and again before a resumed run continues, the runner checks the credentials of every harness the workflow uses. When one has nothing usable, the run stops before any agent starts, exits `2`, and prints the same message software-factory gives:

- `agent-factory workflow: claude-cli: no ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN or stored login`
- `agent-factory workflow: claude-cli: missing required environment: CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY (...)` for a sub-agent step
- `agent-factory workflow: codex-cli: no CODEX_API_KEY or codex login; API billing: codex login --with-api-key; headless: codex login --device-auth`

`--stub` runs skip the check. Each agent step checks again before its CLI starts, and fails with failure kind `auth` when the credential has gone, so a caller of `runWorkflow` gets the same rule.

Every one of these values is a secret:

- Their exact values are redacted from events, progress lines and the final summary line, whatever the variable name looks like (see [the event contract](#event-contract-v1)).
- The runner never writes them to `state.json`. If the issue or brief quotes one, the stored title and body hold `<secret>` in its place, and so do the work branch name and the pull request title and body.
- The checkpoint commit is a snapshot of the working tree. The runner adds nothing to it, but a file that an agent writes into the checkout is in it.

## The environment of child processes

The runner starts three kinds of child process: its own `git` commands, the agent CLIs, and `command` gates (plus the dependency install the red-base check runs).

- `FACTORY_WORKFLOW_TOKEN`, `FACTORY_WORKFLOW_JSON` and `FACTORY_WORKFLOW_URL` are removed from the environment of every child. Only the runner reads them, to load the workflow.
- `GH_TOKEN` and `GITHUB_TOKEN` are passed only to the runner's own network `git` commands (`git push` and `git ls-remote`, which reach the remote through your credential helper) and to the `git clone` of `--clone`. Local `git` commands, agent CLIs and `command` gates do not get them. There is no switch to pass them; an agent or a gate that needs GitHub access must get its own credential from the environment you run in.
- The runner's own `git` commands run with hooks disabled (`core.hooksPath` points at the null device), so a hook that an agent writes under `.git/hooks` does not run with the runner's environment. Repositories that rely on hooks, for example to upload large-file storage objects on push, are not supported yet.
- This is not a guarantee that an agent cannot obtain the token. An agent writes freely in the checkout, including `.git/config`, and the network `git` commands still read that file (a credential helper, a URL rewrite or a remote can be set there). Use a short-lived token scoped to the one repository, with only the permissions the run needs.
- Every other variable is inherited unchanged.

## Where the workflow comes from

The first match wins:

1. `--workflow <name|path|https-url>`. A name is looked up in `$XDG_CONFIG_HOME/factory/workflows/<name>.yaml` and then in the bundled workflows.
2. `FACTORY_WORKFLOW_JSON`: the workflow itself, as JSON.
3. `FACTORY_WORKFLOW_URL`: a remote workflow source over HTTPS. When `FACTORY_WORKFLOW_TOKEN` is set it is sent as a bearer token, to this URL only.
4. `$XDG_CONFIG_HOME/factory/workflows/default.yaml` (default `~/.config/factory/workflows/default.yaml`).
5. The bundled `default` workflow.

The runner never reads a workflow from the target repository unless you pass its path with `--workflow`. A workflow from an env var or a URL cannot use `prompt: { file: ... }`.

## Schema (v1)

The zod contract is `src/contracts/workflow.ts`. The JSON Schema is checked in at `schemas/workflow-v1.schema.json` (regenerate with `npm run gen:schemas --workspace @on-par/agent-factory`).

```yaml
schemaVersion: 1
id: my-flow # lower-case letters, digits, dashes
name: My flow
description: optional
limits: { maxUsd: 20, maxMinutes: 120 } # optional
steps: # 1 to 12
  - id: plan
    label: Plan
    kind: agent # agent | checks | ship
    timeoutMinutes: 30 # optional
    agent:
      harness: claude-cli # claude-cli | codex-cli | stub
      model: claude-opus-5-5
      effort: high # optional: low | medium | high | xhigh | max
      subagents: # optional, claude-cli (and stub) only
        - { name: reader, description: Reads code, prompt: You read only., model: claude-haiku-5-5, readOnly: true }
        - { name: tester, description: Runs tests, prompt: Run the tests., tools: [Read, Grep, Bash] }
    prompt: { builtin: plan } # or { text: "...", skill?: name, sha256?: hex } or { file: prompts/x.md, sha256?: hex }
    gates:
      - { type: file, path: '{{specPath}}' }
  - id: checks
    label: Checks
    kind: checks
    gates:
      - { type: diff }
      - { type: command, name: tests, run: auto } # auto works for compile, tests and lint
      - { type: command, name: visual, run: 'npm run visual-proof', timeoutMinutes: 15 }
      - {
          type: review,
          name: review,
          agent: { harness: claude-cli, model: claude-opus-5-5 },
          prompt: { builtin: review },
        }
    onFail: { rework: plan, maxRounds: 3 } # an earlier agent step, 1 to 5 rounds
  - id: ship
    label: Ship
    kind: ship # must be last
    pr: { draft: true, merge: none } # merge: none | auto
    gates:
      - { type: ci, timeoutMinutes: 60 } # ci gates only on a ship step
```

Rules the validator enforces:

- Unknown keys are rejected at every level. There are no env, secret, argv, condition or parallel fields.
- Step ids are unique. Gate names are unique within a step (a gate without a name is named by its type).
- `onFail.rework` names an earlier `agent` step.
- `harness` is one of `claude-cli`, `codex-cli` or `stub`.
- `subagents` are allowed only on a harness that supports them (`claude-cli`, and `stub` for tests). A sub-agent may set `tools` (an allowlist of tool names) or `readOnly: true` (only `Read`, `Grep` and `Glob`), not both.
- Prompts and `file` gate paths may only use these template variables: `{{issue}}`, `{{repo}}`, `{{branch}}`, `{{specPath}}`, `{{standards}}`, `{{failures}}`.
- A `command` gate's `run` string may only use `{{repo}}`, `{{branch}}` and `{{specPath}}`. Each value is shell-quoted. `{{issue}}`, `{{failures}}` and `{{standards}}` are rejected there, because they carry untrusted text and shell quoting is not safe when an author wraps a variable in double quotes. The command reads them from the environment instead (see below).
- A prompt with `sha256` must match it. File prompts must stay inside the workflow file's directory.

Template variables:

| Variable        | Value                                                                                   |
| --------------- | --------------------------------------------------------------------------------------- |
| `{{issue}}`     | The issue or brief title and body, wrapped as untrusted input                           |
| `{{repo}}`      | `owner/name`, or the checkout directory name                                            |
| `{{branch}}`    | The run's working branch                                                                |
| `{{specPath}}`  | `.factory/run/<run>/spec.md`, relative to the checkout                                  |
| `{{standards}}` | `.factory/constitution.md`, `AGENTS.md` and `CLAUDE.md` from the checkout, when present |
| `{{failures}}`  | Empty, or the failed gates from the previous round, wrapped as untrusted checker output |

Every `command` gate also gets the template values as environment variables, each capped at 100 KiB of UTF-8 (cut on a character boundary). Quote them when you use them (`"$AGENT_FACTORY_ISSUE"`):

| Variable                  | Value                   |
| ------------------------- | ----------------------- |
| `AGENT_FACTORY_ISSUE`     | Same as `{{issue}}`     |
| `AGENT_FACTORY_REPO`      | Same as `{{repo}}`      |
| `AGENT_FACTORY_BRANCH`    | Same as `{{branch}}`    |
| `AGENT_FACTORY_SPEC_PATH` | Same as `{{specPath}}`  |
| `AGENT_FACTORY_STANDARDS` | Same as `{{standards}}` |
| `AGENT_FACTORY_FAILURES`  | Same as `{{failures}}`  |

A `command` gate's `gate.finished` summary names the gate and its exit status or timeout (for example `tests exited 1`). It never repeats the command line. The command line and the output tail go only into `{{failures}}` for the next rework round.

## How a run behaves

- Steps run one at a time, in order. An `agent` step runs its agent, then its gates. A `checks` step runs only its gates. A `ship` step commits any remaining changes, pushes the branch, opens (or reuses) the pull request, then runs its gates.
- All gates in a step run. A `review` gate is skipped when an earlier gate in the same step already failed; it still gets `gate.started` and a `gate.finished` with verdict `skipped`.
- A `review` gate passes when the agent's last `VERDICT:` line says `PASS`.
- A `ci` gate reads every page of check runs, plus the commit statuses, on the pushed head commit. It keeps waiting while a required check of the base branch has not registered (required checks come from branch protection and rulesets, when the token can read them), and fails naming the missing checks when it times out. With no checks at all and no required checks, it passes after a two-minute grace period.
- When a gate fails and the step has `onFail`, the runner re-runs the named step with `{{failures}}` filled in and then continues forward, up to `maxRounds`. Without `onFail`, or after the last round, the run ends `failed`.
- Red base: when a `command` gate fails on a step's first attempt, the runner runs the same command on the base commit in a temporary worktree. If it fails there too, the run ends `blocked` (kind `base-red`). A command the runner could not start at all (for example the program is missing) does not count as failing on the base.
- An agent that prints a line starting `ESCALATE:` ends the run `blocked`.
- A harness failure (rate limit, auth, unavailable, context, timeout) ends the step with `failure: {kind, message, resetAt?}` and the run `failed` (kind `provider`).
- `limits.maxUsd`, `limits.maxMinutes` and `--deadline` end the run `failed` with kind `budget` or `timeout`. Agent and gate timeouts never run past the deadline.
- `limits.maxMinutes` counts active time only: the time the runner process spent on the run. A checkpoint stores the active time so far, and a resumed run starts its clock again from that figure, so the time between an interruption and its resume does not count. `run.finished.durationMs` is the same active time, summed over every segment of the run. After a hard kill, which writes no checkpoint, the active time since the last checkpoint is not counted. `--deadline` is an absolute time and is not adjusted on resume.
- Checkpoints: after each successful step, and on SIGTERM or SIGINT, the runner saves the working tree to `refs/factory/wip/<run>` and writes `state.json`. `--resume <state.json>` restores that tree and continues after the recorded step. Resume refuses a workflow whose sha256 changed.
- Resume needs the same checkout on the same disk. `state.json` records the checkout's absolute path, the work branch, the base and head commits, the event log path and the spec path inside `.factory/run/`; the work tree itself is in the `refs/factory/wip/<run>` commit of that checkout. It does not hold the spec text or the failures of an unfinished rework round, so a resumed rework step starts without `{{failures}}`. In a container, keep the clone directory on a volume and resume in the same path.
- `state.json` is not redacted in general. It holds the workflow source, including the query of a workflow URL, and the issue or brief title and body. Only the exact values of [agent credentials](#agent-credentials) and other secret-looking variables are replaced with `<secret>` in the title and body. Treat it like the checkout itself. On resume of a workflow loaded from `FACTORY_WORKFLOW_URL`, the runner sends `FACTORY_WORKFLOW_TOKEN` again when the stored URL is the same as `FACTORY_WORKFLOW_URL`.

## Signals

On the first SIGTERM or SIGINT the runner:

1. kills every agent and gate command it started (each runs in its own process group),
2. ends the open step with `step.finished` (`ok: false`, failure kind `signal`),
3. saves a checkpoint (`reason: signal`) and writes `state.json`,
4. emits `run.finished` with outcome `interrupted`, then exits with code 1.

A second signal kills the child commands again and exits at once. The runner never falls through to the default signal action. If the shutdown takes longer than 60 seconds, or runs past `--deadline` when that is sooner, the runner kills the children and exits without waiting. A signal that arrives before the run has emitted `run.started` is remembered, and the run stops right after `run.started`.

## Bundled workflows

- `default`: plan (`claude-opus-5-5`), build (`claude-sonnet-5-5`), checks (diff, compile, tests and lint with `run: auto`, plus a review gate; rework build up to 3 rounds), then ship with a CI gate (rework build up to 2 rounds).
- `advisor`: plan (`claude-fable-5-2`), then implement (`claude-opus-5-5` with a `test-writer` and a read-only `code-reader` sub-agent), then the same checks and ship.

Both set `limits.maxUsd` and `limits.maxMinutes`, so a run ends `failed` (kind `budget` or `timeout`) instead of running unbounded. Copy a workflow to `$XDG_CONFIG_HOME/factory/workflows/` to change them. Every model id in the bundled workflows was checked against the `claude` CLI as written.

`agent-factory workflow show default` prints either one fully resolved, with its sha256. The YAML and prompts live in `workflows/` in this package and ship with it.

## Event contract (v1)

The zod contract is `src/contracts/run-events.ts`. The JSON Schema is checked in at `schemas/run-event-v1.schema.json`. Every line is one event:

```json
{
  "v": 1,
  "seq": 7,
  "ts": "2026-12-01T10:00:00.000Z",
  "run": "wf-...",
  "kind": "gate.finished",
  "step": "checks",
  "attempt": 1,
  "data": {
    "gate": "tests",
    "type": "command",
    "verdict": "pass",
    "summary": "1 command(s) passed",
    "durationMs": 5321
  }
}
```

| Kind            | Data                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run.started`   | `runner {version}`, `workflow {id, name, sha256, source, steps [{id, kind}]}`, `work {issue? \| brief?}`, `repo`, `branch`, `baseSha`, `resumedFrom?` |
| `step.started`  | `kind`, `label`                                                                                                                                       |
| `step.finished` | `ok`, `durationMs`, `failure? {kind, message, resetAt?}`                                                                                              |
| `gate.started`  | `gate`, `type`                                                                                                                                        |
| `gate.finished` | `gate`, `type`, `verdict` (`pass` \| `fail` \| `blocked` \| `skipped`), `summary?`, `durationMs`                                                      |
| `rework`        | `from`, `target`, `round`, `maxRounds`, `gates`                                                                                                       |
| `agent`         | `harness`, `model`, `role` (`step` \| `review`), `subagents?`, `summary?`                                                                             |
| `usage`         | `inputTokens`, `outputTokens`, `costUsd?`, `totalUsd`                                                                                                 |
| `artifact`      | `name`, `path?`, `url?`                                                                                                                               |
| `checkpoint`    | `ref`, `sha`, `afterStep`, `stateFile`, `reason` (`step` \| `signal`)                                                                                 |
| `log`           | `level`, `message`                                                                                                                                    |
| `run.finished`  | `outcome`, `kind?`, `reason?`, `pr? {number, url}`, `durationMs`, `totalUsd`                                                                          |

Outcomes: `pr-open`, `completed`, `failed`, `blocked`, `stopped`, `interrupted`.

Ordering rules (`agent-factory workflow events` checks them):

- `seq` starts at 1 and has no gaps. One run id throughout.
- The first event is `run.started` and the last is `run.finished`. There is exactly one terminal `run.finished`; an `interrupted` one may be followed by a resumed segment.
- A later `run.started` must carry `resumedFrom`.
- A step's events sit between its `step.started` and `step.finished`; steps never interleave.

Events carry redacted summaries only, never prompt text or raw tool output:

- Every string field is capped at 2,000 characters before it is validated.
- Free-text fields are redacted: known token formats, `Bearer` values, `Authorization` values with or without a scheme word (`Basic`, `Bearer`, `Digest`, `token`), `key=value` credentials, credentials inside URLs, long key-like strings, and the exact values of environment variables whose names look secret (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`, `*WEBHOOK*`, and `AUTH`, `KEY`, `PAT`, `PASS` or `DSN` as a whole word, and similar; `PATH` and `KEYBOARD_*` do not count; `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` do not count). The agent credentials `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` and `OPENAI_API_KEY` are always included by name. Exact-value redaction skips values shorter than 8 characters. Full 40-character commit shas and slash-separated paths whose parts are short and not random-looking are not treated as long key-like strings, so a relative path or a commit in a summary stays readable. The same rule means a secret that is exactly 40 lowercase hex characters is not caught by the long-key rule in free text; only exact-value and token-format redaction apply to it. A 64-character hex run is redacted. A slash-separated run of 32 or more characters with letters and digits is still redacted as a key in free text when one part is 32 or more characters, or 16 or more characters mixing upper case, lower case and digits.
- `url` and `path` fields are not run through the long-key rule. A `url` loses its user name, password, query and fragment; both keep the token-format and exact-value redaction. A `url` gets exact-value redaction before and after it is parsed, so a value that URL parsing would re-encode is still removed. A pull request URL is reported exactly as the host returned it.
- `run.started.workflow.source` is `bundled:<name>`, `env:FACTORY_WORKFLOW_JSON`, `file:<file name>` or the URL without its query. `checkpoint.stateFile` is relative to the checkout. Neither carries an absolute local path.
- A step failure says which CLI failed and how (`claude exited 1 (rate-limit)`), not what the CLI printed.
- The final summary line on stderr is redacted the same way; the pull request URL on it is cleaned like a `url` field.

## Sub-agents

For `claude-cli`, an agent step's `subagents` are passed to Claude Code as inline JSON with `--agents`, each with its `tools` allowlist when it sets `tools` or `readOnly`. Claude Code ignores `--agents` under `--safe-mode`, so a step that declares sub-agents cannot use safe mode. Steps without sub-agents keep `--safe-mode`.

Before a sub-agent step the runner:

- runs `claude --version` and fails the step with failure kind `cli-version` when the CLI is older than 2.1.327 (earlier releases can lose `--agents` definitions when plugins load),
- emits a `log` event at level `warn` that says the step runs without safe mode.

The step then runs with:

- `CLAUDE_CONFIG_DIR` set to a new, empty directory that is deleted afterwards, so no user settings, user agents, user skills, plugins or saved credentials load,
- `--setting-sources ''`, so no user, project or local settings files load (and no project skills),
- `--settings '{"disableAllHooks":true}'`, so no hooks run,
- `--strict-mcp-config` with no `--mcp-config`, so no MCP servers start.

These flags were checked against Claude Code 2.1.331.

What a sub-agent step does not isolate:

- It runs with `--permission-mode bypassPermissions`, like every other step, so it can run any command and edit any file the process can reach.
- It keeps every built-in tool, and the network.
- It can read the checkout, and Claude Code may still read `CLAUDE.md` from it.
- Admin-managed (policy) settings and managed plugins still apply.
- Because the config directory is empty, the CLI cannot use a login saved in a user config directory or keychain. Pass `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` in the environment; the run refuses to start without one (see [agent credentials](#agent-credentials)).

Run sub-agent steps in a disposable container when you need more isolation than that.

## Running in a container

The runner needs Node 24, git, the agent CLI your workflow uses, and the environment variables above. A container has no stored login, so pass an [agent credential](#agent-credentials) in the environment. Any container runtime works. With an image that has those and this package installed:

```sh
docker run --rm \
  -e GH_TOKEN -e CLAUDE_CODE_OAUTH_TOKEN \
  -e FACTORY_WORKFLOW_URL -e FACTORY_WORKFLOW_TOKEN \
  <image> \
  agent-factory workflow run --repo owner/name --clone /work/repo --issue 42 --events -
```

Read the NDJSON from stdout and the human progress from stderr. To make a run resumable across container restarts, mount a volume for the clone directory and pass `--resume` with its `state.json`. `GH_TOKEN` is passed only to the runner's network `git` commands and used for its API calls; it is not in the agent CLI's environment, but see [the environment of child processes](#the-environment-of-child-processes) for what that does and does not guarantee.
