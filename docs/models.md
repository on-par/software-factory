# Model Routing

Run `factory models` to list models with tiers, cost and availability, and `factory models --doctor` to probe provider CLIs.

Which coding agent CLIs the factory supports, and how to install and sign in to each, is in [agents.md](agents.md).

Each task type maps to a tier, and each tier is a hand-ordered priority list in `defaults.ts` — free local models first (the boss tier starts with `claude-opus-5`), then cloud models ranked by capability. The router takes the first available model in the list; when a model hits a usage limit, rate limit, or error, it automatically fails over to the next one. (`defaults.ts` is the source of truth; the snapshot below can drift.)

| Tier         | Priority order (experimental models excluded)                                                                                              | Cloud cost $/M output       | Use                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | ---------------------------------------- |
| boss         | claude-opus-5 → qwen2.5-coder:14b → gemma4:12b → claude-fable-5 → claude-opus-4-8 → claude-sonnet-5 → gpt-5.6-terra-high                   | $25 → $40 → $25 → $15 → $10 | Specs, design, disputes                  |
| worker       | codex-ollama-qwen3.5:9b → qwen2.5-coder:14b → qwen3.5:9b → qwen3:8b → gpt-5.6-terra-medium → gpt-5.6-sol → gpt-5.1-codex → claude-sonnet-5 | $10 → $10 → $15             | Implementation                           |
| checker      | qwen3.5:9b → gemma4:12b → qwen2.5-coder:14b → qwen3:8b → claude-sonnet-5 → gpt-5.6-luna-high                                               | $15 → $10                   | Verification                             |
| triage       | qwen2.5-coder:14b → claude-sonnet-5 → gpt-5.6-luna-high                                                                                    | $15 → $10                   | Issue triage                             |
| triage_cheap | qwen2.5-coder:14b → claude-haiku-5-5 → claude-sonnet-5 → gpt-5.6-luna-high                                                                 | $0.50 → $15 → $10           | Readiness judge (tool-less JSON verdict) |

`readiness_judge` and `feedback_triage` (PR feedback triage in a feedback round, #3910) use `triage_cheap`, the cheap Haiku-first tier. `models.pins.triage` or `tiers.triage` also set it unless the repo sets `tiers.triage_cheap` explicitly.

Models whose agent CLI is not on PATH are skipped, so a machine with only the Codex CLI routes every phase (PLAN, BUILD, CHECK, review, triage) to Codex models, and a machine with only Claude Code routes to Claude models. PLAN only picks a build route that can run on the machine and logs a `model-override` line when it reroutes. To send a phase to a specific agent when both are installed, pin it in `.factory/config.yaml` (`models.pins.plan`, `build`, `checker`, `triage`), set `route`, or reorder `tiers`. `factory triage --model <id>` picks the triage model for one run.

**Stuck-run steward.** The steward has no packaged model and no Claude requirement. It uses the steward route's `model` pin when set, otherwise the first runnable boss-tier model (models whose CLI is missing are skipped), so a Codex-only machine uses `gpt-5.6-terra-high`. The boss tier has no OpenCode model, so on an OpenCode-only machine pin the steward route model (e.g. `opencode-deepseek-v4-flash`); otherwise the steward fails closed with a `route-misconfigured` escalation.

Local Ollama models cost $0 and lead every tier except boss. They are routed only when Ollama is configured: `OLLAMA_BASE_URL` is set, local-only mode is on, or the repo config sets `providers.ollama: true` or names an Ollama model in `tiers`, `models.pins` or `models.registry`. Without that, the factory skips them and never connects to the Ollama port. `FACTORY_LOCAL_ONLY=1` restricts routing to local models entirely. Experimental models (glm-5.2, qwen-3.5-coder, opencode-sonnet, opencode-deepseek-v4-flash, opencode-deepseek-v4-pro) exist in `defaults.ts` but are only routed when `FACTORY_EXPERIMENTAL=1`.

**Codex GPT phase profiles.** Whenever Codex GPT is the selected provider path (e.g. `providers.anthropic`/`providers.ollama` disabled, or an explicit pin), PLAN defaults to `gpt-5.6-terra-high` (`model_reasoning_effort=high`) and BUILD (`build_codex`) defaults to `gpt-5.6-terra-medium` (`model_reasoning_effort=medium`); the generic `gpt-5.6-sol` → `gpt-5.1-codex` profiles remain as failover. Override per repo with `.factory/config.yaml` (`models.pins.plan` / `models.pins.build`) or per run with `FACTORY_PLAN_MODEL` / `FACTORY_BUILD_MODEL`; the repo file wins over env.

**Model and effort selection.** GPT-6 Astra is available as `gpt-6-astra` through Codex subscription authentication (default effort: `medium`). Pin it explicitly; it does not change the default tier/failover order. In a v2 `.factory/config.yaml`, configure effort independently of model pins:

```yaml
version: 2
models:
  pins: { plan: gpt-6-astra, build: gpt-6-astra, checker: claude-opus-5 }
  efforts:
    gpt-6-astra: { plan: high, build_codex: medium }
    claude-opus-5: high
    opencode-deepseek-v4-flash: low
    'qwen3.5:9b': false
route: codex
```

Each `efforts` key is a registered model ID. A scalar applies to every task for that model; a map applies only to its named task types (for example `plan`, `build_codex`, `build_claude`, `build_opencode`, `check_custom`, `review_pr`, or `triage`; see the routes in `defaults.ts`). Unspecified models/tasks keep their current profile/provider defaults. A fallback uses its own effort configuration. Existing string model pins and `FACTORY_PLAN_MODEL` / `FACTORY_BUILD_MODEL` still work. `factory status --kpis` shows configured effort overrides.

| Harness                                | Native setting                            | Accepted effort values                                              |
| -------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------- |
| Codex                                  | `-c model_reasoning_effort=...`           | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` |
| Claude Code                            | `--effort` and `CLAUDE_CODE_EFFORT_LEVEL` | `low`, `medium`, `high`, `xhigh`, `max`                             |
| OpenCode                               | `--variant`                               | Named effort levels listed for Codex above                          |
| Pi                                     | `--thinking` (`none` is sent as `off`)    | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`          |
| Ollama HTTP / agentic / command worker | `think`                                   | `true`, `false`, `low`, `medium`, `high`, `max`                     |
| GitHub Copilot CLI                     | Not passed yet                            | None: any effort for a `copilot-cli` model fails before execution   |

These are transport options, not a guarantee that every model supports every level. Use a level/variant supported by your selected model and installed CLI; the provider controls model-specific availability and may reject or normalize unsupported levels. Astra in the installed Codex catalog supports `low` through `ultra`; it does not support `none` or `minimal`. Claude's explicit factory effort also overrides inherited `CLAUDE_CODE_EFFORT_LEVEL`. Unknown model IDs, invalid values, and unsupported harness/value combinations fail before execution.

Native references: [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference), [Claude effort](https://code.claude.com/docs/en/model-config#adjust-effort-level), [OpenCode variants](https://opencode.ai/docs/cli/#run), [Ollama thinking](https://docs.ollama.com/capabilities/thinking). Test the factory wiring without credentials or model calls with `npx vitest run packages/core/src/harness/effort.test.ts`.

Every model declares a **harness** — the provider adapter that executes it: `claude-cli`, `codex-cli`, `ollama-http`, `ollama-agentic`, `opencode`, `pi`, or `copilot-cli`. Build tasks require an agentic (file-editing) harness; prompt-only harnesses like `ollama-http` are rejected for builds. A `pi` build pin runs BUILD through the generic commit-only `build_command` route. A `copilot-cli` build pin runs BUILD through the commit-only `build_copilot` route (`route: copilot`). OpenCode models are reachable when the opencode CLI is logged in (`opencode auth login`); `OPENCODE_API_KEY` is an optional override. Per-task tokens and cost are logged to `.factory/state/costs.jsonl` (`factory cost` to inspect).

What a harness receives, must return and how its failures are classified is specified in [harness-contract.md](./harness-contract.md).

## GitHub Copilot CLI model

`copilot-default` is the packaged Copilot CLI model. It is experimental: not yet proven on a live run. Set `FACTORY_EXPERIMENTAL=1` to use it. It is pin-only: it is in no tier, so the default tiers never pick it. It has no `providerModel`, so the factory sends no `--model` and Copilot CLI uses its own default model. Its registry price is zero: Copilot bills premium requests against your Copilot plan, and the factory records no USD cost for these calls. Token counts are recorded only when the CLI reports them. The `contextWindow` of 128000 is a conservative placeholder. Copilot CLI does not document a context window for its default model and manages its own context, so the factory uses the value only for informational notices. To use another Copilot model, add a registry model with `harness: copilot-cli` and `providerModel` set to the name `copilot help config` lists. See [Recipe: Copilot-only](agents.md#recipe-copilot-only).

## OpenCode-only profile

Use this profile when the OpenCode CLI is the only agent CLI on the machine. Every packaged OpenCode model is experimental. Only `opencode-sonnet` is tiered, and only in `worker`. The rest are pin-only and in no tier, so the default tiers never pick one for PLAN, checker or triage.

| Model                        | Tiered or pin-only |
| ---------------------------- | ------------------ |
| `opencode-sonnet`            | tiered (`worker`)  |
| `opencode-deepseek-v4-flash` | pin-only           |
| `opencode-deepseek-v4-pro`   | pin-only           |

A model declared with `trainsOnPrompts: true` (its provider may use request data for training) may not be in any tier, and a repo `tiers` entry naming it fails to load. It can only be pinned.

A registry model on the `claude-cli` harness may set `endpoint` (an https URL) to run through an approved Anthropic-compatible zero-retention intermediary (ADR-0163; today only `openrouter.ai`). It needs a non-null `envKey`, and repo config load rejects any other host. For that model's calls only, the harness sets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` (read from `process.env[envKey]`, never argv), `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL` (the last five from `claudeFlag`) and unsets `ANTHROPIC_API_KEY`. The OpenRouter key must have ZDR enforced.

```json
"deepseek-v4-flash-or": {
  "provider": "custom", "harness": "claude-cli", "endpoint": "https://openrouter.ai/api",
  "envKey": "OPENROUTER_API_KEY", "claudeFlag": "deepseek/deepseek-v4-flash", ...
}
```

### DeepSeek on Claude Code (secondary route)

`claude-openrouter-deepseek-v4-flash` is packaged, experimental and pin-only (in no tier). It needs `FACTORY_EXPERIMENTAL=1` and an `OPENROUTER_API_KEY` with ZDR enforced (guardrail or account setting). It runs Claude Code against OpenRouter's Anthropic-compatible endpoint, and its cost comes from registry prices. Pi (`pi-openrouter-deepseek-v4-flash`, see [Recipe: DeepSeek on Pi through OpenRouter](agents.md#recipe-deepseek-on-pi-through-openrouter)) is the main DeepSeek route. Use this one only when you need Claude Code's sandbox and tooling.

```yaml
# .factory/config.yaml
version: 2
models:
  pins:
    plan: claude-openrouter-deepseek-v4-flash
```

Requirements:

- Set `FACTORY_EXPERIMENTAL=1` in the factory's environment. Without it the router drops experimental models from every tier, pinned tiers included, and `factory models` shows them as `experimental — set FACTORY_EXPERIMENTAL=1 to enable`.
- Have the `opencode` CLI on PATH and logged in (`opencode auth login`). `OPENCODE_API_KEY` is an optional override. `factory models --doctor` probes it.

```yaml
# .factory/config.yaml
version: 2
models:
  pins:
    plan: opencode-deepseek-v4-flash
    build: opencode-deepseek-v4-flash
    checker: opencode-deepseek-v4-flash
    triage: opencode-deepseek-v4-flash
route: opencode
```

| Phase          | Setting                                   | Recommended value            | Why                                                                                                                  |
| -------------- | ----------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| PLAN           | `models.pins.plan`                        | `opencode-deepseek-v4-flash` | The boss tier has no OpenCode model.                                                                                 |
| Worker (BUILD) | `models.pins.build` and `route: opencode` | `opencode-deepseek-v4-flash` | `route: opencode` sends BUILD to `build_opencode`; a pinned build worker's harness also forces the route after PLAN. |
| Checker        | `models.pins.checker`                     | `opencode-deepseek-v4-flash` | The pin replaces the checker tier with this one model.                                                               |
| Triage         | `models.pins.triage`                      | `opencode-deepseek-v4-flash` | The pin replaces the triage tier with this one model.                                                                |

`opencode-deepseek-v4-flash` is served as `opencode-go/deepseek-v4.1-flash` at $0.30/$1.20 per 1M tokens. `opencode-deepseek-v4-pro` (`opencode-go/deepseek-v4-pro`, $1.74/$3.48 per 1M) is a pin-only, stronger option for any phase, with a lower Go monthly quota.

Pin `opencode-sonnet` for any phase. `FACTORY_PLAN_MODEL` / `FACTORY_BUILD_MODEL` still override plan/build per run, and the repo file wins over env.

### DeepSeek V4 Pro boss + V4 Flash worker/checker

Put the stronger `opencode-deepseek-v4-pro` on PLAN (the boss tier) and the cheaper `opencode-deepseek-v4-flash` on BUILD and CHECK (worker/checker) by pinning them separately. Pro has a lower Go monthly quota, so reserve it for the phase that benefits most from it.

```yaml
# .factory/config.yaml
version: 2
models:
  pins:
    plan: opencode-deepseek-v4-pro
    build: opencode-deepseek-v4-flash
    checker: opencode-deepseek-v4-flash
    triage: opencode-deepseek-v4-flash
route: opencode
```

Everything else in this profile applies: set `FACTORY_EXPERIMENTAL=1` and sign in with `opencode auth login` (or set `OPENCODE_API_KEY`).

## Provider order

`models.providerOrder` lists, per role (`boss`, `worker`, `checker`, `triage`), the subscription providers in failover order as model ids, at most one per provider (claude, codex, opencode-go). An unset role keeps today's tier order for that role with opencode-go last:

| Role      | Order                                                                   |
| --------- | ----------------------------------------------------------------------- |
| `boss`    | `claude-opus-5`, `gpt-5.6-terra-high`, `opencode-deepseek-v4-flash`     |
| `worker`  | `gpt-5.6-terra-medium`, `claude-sonnet-5`, `opencode-deepseek-v4-flash` |
| `checker` | `claude-sonnet-5`, `gpt-5.6-luna-high`, `opencode-deepseek-v4-flash`    |
| `triage`  | `claude-sonnet-5`, `gpt-5.6-luna-high`, `opencode-deepseek-v4-flash`    |

An entry that is unknown, not a subscription CLI model, or a second model of a provider already listed fails config load. Nothing uses the lists to switch providers yet.

OpenCode Zen (`opencode/`, metered pay-per-use) models are never shipped, never a `providerOrder` entry, and never a failover target (the router logs `provider_failover_zen_skip`). An explicit Zen primary pin still runs, with one `metered_primary_route` warning. Declare your own model in `models.registry` if you need one.

## Failover Triggers

`failover.triggers` lists failure **kinds**. Inside one call the router falls back only to a later model at the same provider as the first model it attempted; it never moves to another provider mid-call.

| Kind                                                                                                     | Behavior                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage_cap`                                                                                              | Always ends the call. The phase reruns on the next provider (`models.providerOrder`) at the phase boundary.                                                                                               |
| `rate_limit`                                                                                             | Retry the same model with cooldown up to `maxRetries`, then, if listed, the next model at the same provider; with `models.providerOrder` set, the stage reruns on the next provider when it stays capped. |
| `unavailable` (timeout, 5xx, empty response, CLI missing, generic error after one retry, signed-out CLI) | Next model at the same provider, if listed.                                                                                                                                                               |
| `auth` (rejected or revoked credentials)                                                                 | Next model at the same provider, if listed.                                                                                                                                                               |
| `other` (deterministic, e.g. schema or verify failures)                                                  | Never falls back; cannot be listed.                                                                                                                                                                       |

The default is `['rate_limit', 'unavailable', 'auth']`. An entry that is not one of `rate_limit`, `auth`, `unavailable` or `usage_cap` (including `other` and legacy reason names such as `timeout`) fails config load. Listing `usage_cap` loads with one warning and has no effect. The unread `escalateAfterTierExhausted` key was removed; a config that still sets it loads with one deprecation warning.

## Declaring a custom harness

Add a top-level `harnesses` section to `.factory/config.yaml` to name your own agent CLI, then reference its id from a `models.registry` model's `harness` field (and pin or tier that model). For a step-by-step walkthrough, see [Bring your own agent](agents.md#bring-your-own-agent).

```yaml
version: 2
harnesses:
  my-agent:
    command: my-agent
    prompt: stdin
    output: stdout
    agentic: true
    usage: none
    errorPatterns:
      rate_limit: '429|rate limit'
    probe: my-agent --version
models:
  registry:
    my-model:
      provider: custom
      tier: worker
      costPerMtokInput: 0
      costPerMtokOutput: 0
      contextWindow: 200000
      capabilities: [implementation]
      envKey: null
      harness: my-agent
  pins:
    plan: my-model
```

- `prompt`: `stdin`, `file` or `arg`.
- `output`: `stdout`, `file:{outFile}` or `jsonl-last-message`.
- `usage`: `none` or `jsonl`.
- `usage: jsonl` sums `input_tokens` and `output_tokens` from the JSON lines on stdout, either top-level or under a `usage` object. Lines without both counts are ignored.
- `errorPatterns` maps a failure reason (`rate_limit`, `usage_cap`, `timeout`, `error`, `empty_response`, `unavailable`, `local_auth`, `schema_invalid`, `apply_failed`, `verify_failed` or `unknown`) to a regular expression. Patterns are tested case-insensitively against stderr, then stdout, in declaration order, and only when the command exits non-zero; the first match selects the reason. A timeout always wins. A plain list of regular expressions is also accepted: a match is classified by the built-in rules (an unrecognised match becomes `error`).
- `errorPatterns` and `probe` (a command; exit 0 means reachable) are optional.
- Ids of built-in harnesses cannot be redeclared.
- The model can be pinned for PLAN, BUILD, CHECK and review. A BUILD pin needs `agentic: true` and runs the `build_command` task. A non-agentic build pin is refused when config loads.
- `factory doctor` and `factory models --doctor` run `probe` and report the harness as available (exit 0) or unavailable (with the failure). With no `probe`, the harness is reported as unverified, which is a warning and not a failure.
- A declared `agentic: true` harness used by a `models.registry` model counts as the coding agent in `factory doctor` when the first word of `command` is on PATH; when it is not, doctor names the configured command.

The factory runs the declared command through the built-in `command` harness, in the run's worktree:

- `{model}` is the provider model id, `{worktree}` is the run's worktree, and `{outFile}` is a temp file the factory reads back when `output` is `file:{outFile}`.
- Values are shell-escaped, so metacharacters reach the agent as literal text. Write placeholders unquoted in the template; the factory supplies the quoting.
- `prompt: arg` appends the prompt, and `prompt: file` appends the path of a temp prompt file, as the last argument. `prompt: stdin` pipes the prompt in.
- `command` is a reserved id and cannot be declared.
