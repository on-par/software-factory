# ADR-0182: Sandbox network enforce is the default, and each harness declares its run hosts

- Status: Accepted
- Date: 2026-12-05
- See also: [ADR-0179](0179-copilot-cli-gets-one-credential-and-blanket-tool-approval-only-under-containment.md)

## Context

On `sandbox-exec` with a non-empty `sandbox.network.allow`, every run goes through a per-run egress proxy. Until now `sandbox.network.mode` defaulted to `report`, so the proxy forwarded every host and only logged the ones missing from `sandbox.network.allow`. The allowlist was a report, not a control. An agent could reach any host, and nobody had to decide which hosts a run needs.

To enforce by default, the allowlist must already hold the hosts that each harness's model calls need. Otherwise every default run would fail.

## Decision

`sandbox.network.mode` defaults to `enforce` (#4387). Under enforce the sandbox profile denies direct outbound connections, and the proxy refuses any host that is not on the allowlist with a 403.

Each harness declares only the hosts a normal run needs. Sign-in, updates, plugins and telemetry are left out, because sign-in happens outside the sandbox and the others are not needed to run. The declarations live in one table, `HARNESS_ALLOW_HOSTS` in `packages/core/src/sandbox/egress-proxy.ts`. The default enforce allowlist is the base list (`sandbox.network.allow`) plus the hosts of the harnesses this repo's routes and pins can use. A harness that no route or pin uses adds nothing. `factory doctor` resolves the same allowlist and names the notable hosts it blocks.

These stay blocked by default:

- `gh` and git hosts that are not on the base list, such as `api.github.com` (unless Copilot is configured) and `codeload.github.com`. Git over ssh cannot be allowed through the allowlist.
- Package installs for pip, Go, cargo and other ecosystems. npm and NuGet registries are added when the repo has a `package.json` or a .NET project.
- Telemetry hosts.

A repo that needs more adds hosts to `sandbox.network.allow` in `.factory/config.yaml`. A repo that wants the old behavior sets `sandbox.network.mode: report`, or the run sets `FACTORY_SANDBOX_NETWORK=report`.

## Consequences

- This is a Breaking change, and CHANGELOG.md has the entry. Runs that used `gh`, pip, Go, cargo, git over ssh or Codex MCP servers inside the sandbox lose network until the repo allows the host or switches to report.
- A new harness needs a row in `HARNESS_ALLOW_HOSTS` in the same PR, or its runs fail under enforce.
- No run has proven a mid-run token refresh through `platform.claude.com` or `auth.openai.com`. Both hosts stay on the lists so a refresh can still work. Removing either one needs a run that shows the refresh is not needed.
