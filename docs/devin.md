# Devin through T3 ACP

This document is setup guidance for agents performing Devin setup through
T3 Code's Agent Client Protocol (ACP) integration. It is not a consumer
instruction file. Follow the shared
[client connection reference](../.agents/skills/setup-basic-memory/references/client-connection.md)
for the inspect, reuse, conflict, and reporting rules; this page supplies the
Devin-specific observations. Workflow policy stays canonical in the installed
skills. Codex agent TOML profiles in `.codex/agents` remain explicitly
Codex-specific and do not apply to Devin.

If an expected MCP tool is missing, use the shared [missing-tool checklist](../.agents/skills/setup-basic-memory/references/client-connection.md#missing-tool-checklist).

## How T3 runs Devin

- T3 Code launches the Devin CLI in ACP mode (`devin acp`) as a registered
  provider (`acpRegistry_devin`). This matches the official registry shape,
  where an ACP registry entry declares `"cmd": "devin", "args": ["acp"]`.
- Model and option selection happens in T3, not in Devin configuration.
  `orchestrator_capabilities` advertises the provider instance with its
  launchable models and per-model options (`mode`, `thought_level`, `speed`
  on the SWE models). Delivery profiles store exactly this vocabulary; see
  [delivery profiles](delivery-profiles.md). Never assume Codex profiles
  apply to Devin and never substitute a target silently.
- Child permission mode is inherited from the parent thread by default:
  omit `runtimeMode`, or pass `"inherit"` explicitly; see
  [deliver-issue](../.agents/skills/deliver-issue/SKILL.md).

## Workflow discovery (runtime-verified)

Verified in a fresh Devin ACP session against a disposable consumer fixture
(root `AGENTS.md`, one installed skill, one reference-only pointer):

- Root instructions: the session reported the fixture's marker phrase
  verbatim, so root `AGENTS.md` is loaded.
- Installed skills: `.agents/skills` links are discovered and readable; the
  session read the installed skill's frontmatter `name`.
- Reference-only pointers: the session resolved a root-instructions pointer
  to a library reference-only skill and read its
  `distribution: reference-only` frontmatter.
- No discovery adapter was needed: the existing installation suffices.

During the same day's deliveries, fresh Devin ACP sessions read the library
root `AGENTS.md` and the `implement-issue` skill, edited files, and ran
validation commands with no approval prompts.

## Configuration locations and precedence

From the official Devin documentation (docs.devin.ai) — recorded as
documentation, not runtime-verified in this checkout except where the MCP
source table below says otherwise:

- Local per-user ACP registry: `~/.windsurf/acp/registry.json`
  (Devin Desktop), `~/.windsurf-next/acp/registry.json` (Devin Desktop
  Next), `%USERPROFILE%\AppData\Roaming\Code\User\acp\registry.json`
  (Windows).
- Team administrators can push an ACP registry through the
  "ACP Registry Config" setting in Devin Settings.
- CLI: `--config <path>` selects a configuration file; `--model` (or the
  `DEVIN_MODEL` environment variable) sets the default model for new ACP
  sessions; `--respect-workspace-trust` defaults to `true`.
- `devin rules` manages always-on context ("rules"); `devin rules paths`
  lists the rule directories.
- `devin mcp add/remove/login` manages CLI-side MCP configuration with
  scopes; `/mcp` is the in-session command. The documented scopes map to
  `.devin/mcp_config.local.json` (local), `.devin/mcp_config.json`
  (project), and `~/.config/devin/mcp_config.json` (user;
  `%APPDATA%\devin\mcp_config.json` on Windows).

The override order between a team-pushed registry and the local registry
file was not probed at runtime here and stays explicitly unverified.

## MCP sources

Devin does not receive MCP servers only from the T3 harness. T3's ACP
exposure is one source; Devin also reads its own configuration and imports
MCP configuration from other tools unless `read_config_from` disables that
import. The status below uses Devin CLI **3000.17.16 (fd34b432f577)** on
macOS. `Observed` means a fresh print-mode Devin session in a throwaway
project made a native `ping` MCP tool call to a harmless local stdio server,
and the returned run ID matched the server process's own log. The control
project contained only a permissions-only `.devin/config.json` with no MCP
keys, and the requested server was absent. No user-home MCP
configuration was created, edited, deleted, or called; user-level file sources
are therefore never `observed` in this test.

| MCP source | Status | Evidence or citation |
| --- | --- | --- |
| Servers exposed by T3 over ACP | **Observed** (in ACP sessions, not by the macOS probe) | A fresh Linux Devin ACP session using Devin CLI 3000.11.234 and T3 0.1.7 listed the configured Basic Memory server and tools without Devin-side configuration; [issue #43](https://github.com/AndreaBarghigiani/agent-workflows/issues/43) separately listed and called a T3-only registration with Devin CLI 3000.17.16 and T3 0.1.16 on macOS. |
| `.devin/mcp_config.local.json` | **Observed** | Native `ping` call succeeded with a distinct probe server and matching run ID. |
| `.devin/mcp_config.json` | **Observed** | Native `ping` call succeeded with a distinct probe server and matching run ID. |
| Ancestor and nested `.devin/mcp_config.json` / `.devin/mcp_config.local.json` files | **Documented, not tested** | [Configuration Precedence](https://docs.devin.ai/cli/reference/configuration/global-vs-local) documents these project MCP files as discovered by walking up from `cwd` and includes nested `.devin/` directories (such as in a monorepo) in that discovery scope; the throwaway-project probes covered only direct files at the selected project root. |
| `.mcp.json` (Claude project import) | **Observed** | Native `ping` call succeeded with a distinct probe server and matching run ID. |
| `.cursor/mcp.json` (Cursor import) | **Observed** | Native `ping` call succeeded with a distinct probe server and matching run ID. |
| `.claude/settings.json` and `.claude/settings.local.json` | **Observed** | A top-level `mcpServers` entry in each file produced a native `ping` call with a distinct probe server and matching run ID. |
| `opencode.json` | **Observed, with a v2 caveat** | A legacy top-level `mcp.<name>` entry produced a native `ping` call with a matching run ID. The current v2 `mcp.servers.<name>` shape did not work in two attempts: Devin exposed a malformed server named `servers`, no probe process launched, and no `ping` call succeeded. |
| `.zed/settings.json` | **Observed** | A top-level `context_servers` entry produced a native `ping` call with a distinct probe server and matching run ID. |
| `~/.config/devin/mcp_config.json` (`%APPDATA%\devin\mcp_config.json` on Windows) | **Documented, not tested** | [MCP Configuration](https://docs.devin.ai/cli/extensibility/mcp/configuration) and [Configuration Precedence](https://docs.devin.ai/cli/reference/configuration/global-vs-local) define the user scope. |
| `~/.claude.json`, `~/.claude/settings.json`, `~/.claude/settings.local.json`, `~/.claude/mcp_servers.json` | **Documented, not tested** | [Configuration Import](https://docs.devin.ai/cli/reference/configuration/read-config-from) lists these Claude user sources. |
| `~/.codeium/<channel>/mcp_config.json` | **Documented, not tested** | [Configuration Import](https://docs.devin.ai/cli/reference/configuration/read-config-from) says the channel matching the Devin channel is read (`windsurf`, `windsurf-next`, or `windsurf-insiders`). |
| `~/.config/opencode/opencode.json` | **Documented, not tested** | [Configuration Import](https://docs.devin.ai/cli/reference/configuration/read-config-from) lists the OpenCode global source. Its user-scope behavior was not probed; see the project row for the observed v2 schema caveat. |
| `~/.config/zed/settings.json` | **Documented, not tested** | [Configuration Import](https://docs.devin.ai/cli/reference/configuration/read-config-from) lists the Zed global source. |
| Legacy `mcpServers` in `.devin/config.json` and `.devin/config.local.json` | **Observed migration input** | Each legacy entry produced a native `ping` call with a matching run ID; startup migrated it into the corresponding dedicated `mcp_config` file and removed it from the legacy file. |
| Legacy `mcpServers` in `~/.config/devin/config.json` (`%APPDATA%\devin\config.json` on Windows) | **Documented migration input, not tested** | [Configuration Precedence](https://docs.devin.ai/cli/reference/configuration/global-vs-local) says pre-v3000.3 entries in `config.json` files are migrated automatically on startup. |
| Runtime `--config <path>` interaction with MCP files | **Unverified** | The CLI help and command reference name a configuration-file override, but the documentation does not define how that override interacts with dedicated `mcp_config` discovery; it was not probed. |
| Devin Cloud, team/enterprise MCP, and plugin-bundled MCP servers | **Documented, not tested** | [Configuration Import](https://docs.devin.ai/cli/reference/configuration/read-config-from) describes cloud-provided MCP servers and plugins. [Plugins](https://docs.devin.ai/cli/extensibility/plugins/overview) can declare MCP servers, can be installed locally or through cloud/user manifests, and can be required by a repository's `.devin/config.json`; enterprise restrictions and plugin activation were not exercised. |

For the OpenCode and Zed user import rows above, Devin's documented paths are
literal `~/.config/...` locations, unlike Devin's own `<xdg>/devin/...` user
files; behavior under a custom `$XDG_CONFIG_HOME` directory is untested.

In the issue #43 T3 test (T3 0.1.16, Devin CLI 3000.17.16, macOS), a server
registered only in T3 was listed and callable in a fresh session. When the
same exact name was in T3 and a project file, Devin showed one entry and T3's
entry answered; user-level files were not tested
([shared same-name results](../.agents/skills/setup-basic-memory/references/client-connection.md#same-name-registrations-in-t3-sessions)).
In the same test, `.devin/mcp_config.json` answered over `.mcp.json` for a
shared name absent from T3; broader precedence among T3-provided servers,
Devin-owned scopes, imports, cloud configuration, and plugin-bundled servers
remains unverified.

**Agent reporting rule:** when T3 has no registration for a service, report
Devin's connection as **unknown**, never as missing. Devin may still load that
service from a project or user source above. Unless the effective configuration
has been inspected read-only and redacted, say that the Devin-side state is
unknown rather than inferring either presence or absence.

## Basic Memory

Client MCP configuration and project routing are separate concerns:

- T3 can expose its configured MCP servers to Devin ACP sessions. A fresh
  session listed the configured Basic Memory server and its tools without any
  Devin-side configuration. That verified connection came through the harness
  in that fixture, but T3 exposure is not the only possible source: the MCP
  source table above means a missing T3 registration makes the Devin-side
  connection unknown, not missing.
- A scoped native read was verified from a fresh Devin session:
  `list_memory_projects` returned the server's project list, and
  `read_note` returned a note by exact permalink. Neither call needed an
  explicit `project` argument — scoping resolved from the harness-configured
  server, because the fixture consumer declares no routing of its own.
- Consumer project routing (the managed `AGENTS.md` vault block, or the
  legacy `.agents/memory/config.md` and the manifest's
  `memory.routing_source`) is a library artifact and stays independent of
  the Devin client connection. Memory setup follows the shared connection
  reference; no Devin-specific memory steps were required. The
  [project-scope connection generation](memory/connections.md) takes no
  Devin file because this toolkit does not write Devin configuration, so
  `devin` is not a valid `clients` selection. That is a toolkit support
  boundary, not evidence that Devin cannot read MCP configuration.
- A memory-declined consumer needs no Devin-side memory configuration and
  no memory probes: the fixture consumer used for discovery declared no routing,
  and the Devin session required nothing beyond what T3 already exposes. Other
  non-memory MCP configuration may still exist through the sources above.
- Memory writes from Devin sessions were not tested; they are not authorized
  by verification work.

## Untested

- Standalone Devin CLI outside T3 (interactive sessions, `/login`,
  `--export`/ATIF output); the macOS MCP probe used non-interactive print mode.
- Windows. Prior workflow discovery remains Linux-only; the MCP source probe
  was macOS-only.
- User-level MCP files and account/team/cloud/plugin-provided MCP servers.
- Team-registry versus local-registry precedence, broader MCP source
  precedence, and `--config` override behavior at runtime.
- Devin CLI versions other than the ones recorded below; official docs note
  that ACP capabilities are advertised by the installed runtime and can
  differ by version and account.

## Evidence

- Linux validation used Devin CLI 3000.11.234 and T3 0.1.7.
- Fresh ACP sessions exercised implementation, inherited permissions, skill
  discovery, and a scoped memory read. Availability depends on the runtime
  and account.
- The macOS MCP source probe used Devin CLI 3000.17.16 (fd34b432f577),
  symlink-free throwaway projects, an isolated throwaway home/config/data/cache
  environment, and a local newline-delimited JSON-RPC stdio server exposing
  only `ping`. In the control project the requested server was absent and no
  server process launched. Separate fresh sessions returned server-generated
  run IDs matching the server log for `.devin/mcp_config.local.json`,
  `.devin/mcp_config.json`, `.mcp.json`, `.cursor/mcp.json`,
  `.claude/settings.json`, `.claude/settings.local.json`, a legacy
  `mcp.<name>` OpenCode entry in `opencode.json`, `.zed/settings.json`, and
  legacy `mcpServers` entries in `.devin/config.json` and
  `.devin/config.local.json`. The legacy Devin entries were migrated into the
  corresponding dedicated MCP files during startup. The current OpenCode v2
  `mcp.servers.<name>` shape was retried once after its surprising failure;
  both attempts instead exposed a malformed server named `servers` and never
  launched the probe process. The throwaway projects were removed afterwards;
  no home-directory MCP configuration was created, edited, deleted, or called,
  and no user-level server registration was read into the probe or recorded.

## Gaps

- Registry precedence details (team versus local) are documented as separate
  mechanisms but the effective override order was not reproduced here.
- Memory tool *listing* and one scoped read are verified; the remaining
  memory surface (search across projects, schema tools, writes) is untested
  from Devin sessions.
