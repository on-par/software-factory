# Sandbox egress

Under `sandbox-exec` (macOS) with a non-empty `sandbox.network.allow`, each run's agent traffic goes through a local proxy. The proxy logs every host it sees (`egress_host`) and a per-run summary (`egress_summary`). By default (`enforce` mode) the proxy refuses hosts that are not on the allowlist (see below). Set `sandbox.network.mode: report` to forward and report them instead.

An empty `sandbox.network.allow` denies all egress, and the proxy does not run.

Allowlist entries are an exact host, `*.suffix` (subdomains only, never `suffix` itself), or `.suffix` (`suffix` and all its subdomains, e.g. `.nuget.org` matches `nuget.org` and `api.nuget.org` but not `nuget.org.example.com`).

## Enforce mode

Enforce mode is the default. It makes the allowlist a real control on `sandbox-exec`. `FACTORY_SANDBOX_NETWORK` overrides `sandbox.network.mode`; only the exact values `report` and `enforce` are honored. `factory doctor` shows the mode in effect on its `sandbox network` line.

- The Seatbelt profile denies all outbound network except loopback (where the run's proxy and leased dev servers listen) and the mDNSResponder socket (DNS).
- The proxy answers `403` to any host not on `sandbox.network.allow` and never connects upstream. It reports each refused host once per run as an `egress_denied` warn event.
- No `sandbox-degraded` warning is logged, and BUILD reports `net allowlist enforced`.

The hosts of each configured harness (below) and of each detected package ecosystem are added for you. Anything else, such as `gh`, git archive downloads from `codeload.github.com`, or pip, Go and cargo installs, is refused until you add its host to `sandbox.network.allow`. `factory doctor` lists them on its `sandbox network` line.

Known limits: git over ssh, other unix sockets (ssh-agent, docker.sock, gpg-agent), and tools that ignore `HTTPS_PROXY` lose network access. Loopback stays open. `firejail` and `docker-sandbox` are unchanged and `firejail` still logs `sandbox-degraded`.

## Report mode

Set `sandbox.network.mode: report` (or `FACTORY_SANDBOX_NETWORK=report`) to turn enforcement off. The proxy then forwards hosts that are not on the allowlist and reports them, and BUILD reports the network as `open (report-only)`. A config that sets the mode keeps that mode.

```yaml
# .factory/config.yaml
sandbox:
  network:
    mode: report
```

## Per-harness hosts

A harness is configured when a route or a `models.pins` entry can run on it. Each configured harness adds the hosts a normal run needs, only when `sandbox.network.allow` is non-empty. A harness that is not configured adds nothing.

| Harness       | Hosts added                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-cli`  | `api.anthropic.com`, `platform.claude.com`                                                                                                      |
| `codex-cli`   | `chatgpt.com`, `auth.openai.com`, `api.openai.com`                                                                                              |
| `copilot-cli` | `api.githubcopilot.com`, `api.individual.githubcopilot.com`, `*.business.githubcopilot.com`, `*.enterprise.githubcopilot.com`, `api.github.com` |
| `opencode`    | `opencode.ai`, `models.opencode.ai`, plus `openrouter.ai` when an `openrouter/*` model is configured                                            |
| `pi`          | `openrouter.ai`                                                                                                                                 |

Sign-in, updates, plugins and telemetry are not on these lists. Sign-in happens outside the sandbox. Copilot needs `api.github.com` for its entitlement check, so that host is open only when Copilot is configured. Codex MCP servers from `~/.codex/config.toml` are refused.

## Per-ecosystem registry defaults

Registry hosts are pre-allowed only for ecosystems detected in the repo root, and only when `sandbox.network.allow` is non-empty.

| Ecosystem        | Detected when the repo root has                           | Hosts added                                  |
| ---------------- | --------------------------------------------------------- | -------------------------------------------- |
| Node (npm, yarn) | a `package.json` file                                     | `registry.npmjs.org`, `registry.yarnpkg.com` |
| .NET (NuGet)     | a `.sln`, `.slnx`, `.csproj`, `.fsproj` or `.vbproj` file | `api.nuget.org`, `*.nuget.org`               |

Notes:

- A repo with both gets both sets of hosts.
- Detection looks at the repo root only, not subdirectories.
- `*.nuget.org` matches subdomains, not `nuget.org` itself.
- Hosts already on your list are not duplicated.
- To allow any other registry (private feeds, pnpm mirrors, and so on), add it to `sandbox.network.allow`. Use an exact host or a `*.suffix` pattern.

```yaml
# .factory/config.yaml
sandbox:
  network:
    allow:
      - api.anthropic.com
      - github.com
      - npm.internal.example.com
```

## Evidence commands

Evidence commands run with no allowlist and no proxy. Outbound is denied except loopback: `sandbox-exec` adds a `localhost:*` allow, and firejail's `--net=none` keeps a loopback-only namespace. Test runners that use a loopback host (for example `dotnet test`) therefore work. DNS is not allowed.

## Telemetry hosts

Known vendor telemetry hosts are classified separately from other unlisted hosts:

- `datadoghq.com`
- `*.datadoghq.com`
- `datadoghq.eu`
- `*.datadoghq.eu`
- `telemetry.individual.githubcopilot.com`
- `copilot-telemetry.githubusercontent.com`
- `default.exp-tas.com`

The `egress_host` log line marks them, for example `app.datadoghq.com (telemetry, not on allowlist)`. The `egress_summary` line counts them in their own group, for example `3 host(s) used, 1 not on allowlist: example.org; 1 telemetry not on allowlist: app.datadoghq.com`.

### Blocking telemetry

Set `sandbox.network.blockTelemetry` to `true` to refuse telemetry hosts. The default is `false`.

```yaml
# .factory/config.yaml
sandbox:
  network:
    blockTelemetry: true
```

When it is on, the proxy answers telemetry hosts with HTTP 403, even if they are on the allowlist. Blocked hosts are still logged. It only takes effect where the proxy runs: `sandbox-exec` with a non-empty allowlist.
