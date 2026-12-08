# Harness detection

`scripts/harness_detect.ts` reports which MCP client harnesses are installed
on this machine and where their known configuration locations live. It is a
read-only probe for reuse outside the MCP configuration flow: the versioned
JSON contract is independent of `mcp_configure`'s assessment, planning and
apply machinery. The command line wiring is exposed as
`mcp_configure harnesses`; the reusable library API is
[`scripts/harness_detect.ts`](../scripts/harness_detect.ts).

## Invocation

```sh
node bin/agent-workflows.ts mcp_configure harnesses [--root ROOT] [--format json|summary]
node scripts/mcp_configure.ts harnesses [--root ROOT] [--format json|summary]
node scripts/harness_detect.ts [--root ROOT] [--format json|summary]
```

`--root` selects the project checkout used for project-scope probes and
defaults to `.`. `--format json` is the default and prints exactly one JSON
document; `--format summary` prints a deterministic human-readable rendering
of that already-redacted report. Invalid options are usage errors (exit 2).
The probe itself writes nothing and returns exit 0.

Library callers use:

```ts
import {
  detectHarnesses,
  formatHarnessSummary,
} from './scripts/harness_detect.ts';

const report = detectHarnesses({ root: '.' });
const text = formatHarnessSummary(report);
```

`detectHarnesses` also accepts `platform`, `env` and `home` overrides. Those
inputs make fixture tests deterministic and let callers probe an inherited or
captured environment rather than the current process environment.

## JSON contract

The normative Draft 2020-12 schema is
[`harness-detection.schema.json`](harness-detection.schema.json). Version 1
reports:

- `kind: "harness-detection"` and `version: 1`.
- `platform`: the probed Node platform id and whether it is a known
  inspection platform.
- `harnesses`: one entry per supported harness on known platforms, plus only
  the unsupported harnesses for which detection evidence was found.
- `probed_unsupported`: every unsupported harness id probed on known
  platforms, including ones absent from `harnesses` because no evidence was
  detected.
- `notes`: report-level redacted notes.

Each harness entry carries its stable `id`, display `name`, `support`,
`presence`, `mcp_translator`, `checkout_config_verified`, executable probe,
project/user configuration probes and redacted notes. `presence` is
`detected` when either an executable candidate or at least one configuration
location exists; otherwise a probed supported harness is `absent`. Undetected
unsupported harnesses are omitted from `harnesses` but remain listed in
`probed_unsupported`.

The schema uses `additionalProperties: false` throughout. Consumers such as
delivery-capability inventory should treat version 1 as the compatibility
contract rather than relying on incidental output ordering.

## Read-only boundary and redaction

The probe never writes files, never launches `which`, `where` or a client
binary, never opens sockets and never mutates `process.env`. Executable
detection is purely lexical plus filesystem metadata: each candidate name is
checked against non-empty `PATH` segments with `stat` and execute-access
checks; directories and non-executable files are ignored.

Output is deliberately redacted:

- Project configuration locations are repo-relative, for example `.mcp.json`.
- User configuration locations use `~` or the environment variable that
  supplied the base directory (`$XDG_CONFIG_HOME`, `$CLAUDE_CONFIG_DIR`,
  `$CODEX_HOME` or `$OPENCODE_CONFIG`), never the raw directory value.
- Executable paths are matched to the most specific directory when the project
  root and home directory are nested: below the project root they render as
  `<project>/...`; below the home directory, allowlisted user binary
  directories (`~/bin`, `~/.local/bin`) render literally and any other home
  subdirectory reduces to `~/.../<command>`; in standard operating-system
  binary directories they use that standard directory literal; and anywhere
  else they reduce to `<PATH>/<command>`.
- T3 Antigravity instance directory names are replaced by `<instance>` for a
  single instance or `<instance-1>`, `<instance-2>`, ... in sorted order for
  multiple instances.
- Permission or inspection failures are reported only through redacted notes.

## Supported harnesses

Claude Code, Codex, OpenCode and Antigravity are supported: the toolkit has
an MCP translator and a verified project-checkout MCP configuration path for
them. They are always included on Linux and macOS, whether detected or absent.

| Harness | Executable candidates | Project configuration (Linux and macOS) | User configuration |
| --- | --- | --- | --- |
| Claude Code (`claude`) | `claude` | `.mcp.json` file; `.claude/settings.local.json` file; `.claude/settings.json` file | `~/.claude.json` file. If `CLAUDE_CONFIG_DIR` is non-empty: `$CLAUDE_CONFIG_DIR/.claude.json` and `$CLAUDE_CONFIG_DIR/settings.json` files; otherwise `~/.claude/settings.json` file. Same on Linux and macOS. |
| Codex (`codex`) | `codex` | `.codex/config.toml` file | If `CODEX_HOME` is non-empty: `$CODEX_HOME/config.toml` file; otherwise `~/.codex/config.toml` file. Same on Linux and macOS. |
| OpenCode (`opencode`) | `opencode` | `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, `.opencode/opencode.jsonc` files | `<xdg>/opencode/opencode.json` and `<xdg>/opencode/opencode.jsonc` files, plus `$OPENCODE_CONFIG` file when that variable is non-empty. `<xdg>` is `$XDG_CONFIG_HOME` when non-empty, otherwise `~/.config`. Same on Linux and macOS. |
| Antigravity (`antigravity`) | `agy` | `.agents/mcp_config.json` file | T3 provider instances and `~/.gemini/antigravity/mcp_config.json` file. Same on Linux and macOS. |

For Antigravity under T3, the probe inspects immediate subdirectories of
`~/.t3/userdata/providers/antigravity` without recursion. For every instance
it probes `config/mcp_config.json` as a file and `antigravity-acp` as a
directory, rendered as
`~/.t3/userdata/providers/antigravity/<instance>/...`. If the provider
directory is absent or has no instance subdirectory, the report records
`~/.t3/userdata/providers/antigravity` as an absent directory. An unreadable
provider directory produces a redacted note rather than an exception or raw
path leak.

## Unsupported harnesses

Cursor, Devin, Grok, JetBrains and Zed are probed on known platforms even
though this toolkit has no supported MCP translator for them. They are
included only when detected, with `support: "unsupported"`,
`mcp_translator: "unsupported"` and `checkout_config_verified: false`.

| Harness | Executable candidates | Project configuration | User configuration on Linux | User configuration on macOS |
| --- | --- | --- | --- | --- |
| Cursor (`cursor`) | `cursor` | `.cursor/mcp.json` file | `~/.cursor/mcp.json` file; `<xdg>/Cursor/User/settings.json` file | `~/.cursor/mcp.json` file; `~/Library/Application Support/Cursor/User/settings.json` file |
| Devin (`devin`) | `devin` | none | `~/.devin` directory; `<xdg>/devin` directory; `~/.windsurf/acp/registry.json` file; `~/.windsurf-next/acp/registry.json` file; `~/.t3/userdata/providers/acpRegistry_devin` directory | Linux locations plus `~/Library/Application Support/Devin` directory |
| Grok (`grok`) | `grok` | none | `~/.grok` directory; `<xdg>/grok` directory; `~/.t3/userdata/providers/grok` directory | Linux locations plus `~/Library/Application Support/Grok` directory |
| JetBrains (`jetbrains`) | `idea`, `webstorm`, `pycharm`, `goland`, `rustrover`, `phpstorm`, `rubymine`, `clion`, `rider`, `datagrip`, `fleet` | none; `.idea/` is project metadata and is not machine-installation evidence | `<xdg>/JetBrains` directory | `~/Library/Application Support/JetBrains` directory |
| Zed (`zed`) | `zed`, `zeditor` | `.zed/settings.json` file | `<xdg>/zed/settings.json` file | `<xdg>/zed/settings.json` file |

Here `<xdg>` is `$XDG_CONFIG_HOME` when non-empty and `~/.config` otherwise.
Detection is intentionally independent of translator support: an installed
Grok or Devin harness is reported as present even though registrations cannot
be translated into a verified checkout configuration.

## Unknown platforms

Linux (`linux`) and macOS (`darwin`) are the known inspection platforms. On
any other platform the report sets `platform.status` to
`unknown-inspection`, probes no executable or configuration path, leaves
`probed_unsupported` empty, and includes the four supported harnesses with
`support: "unknown-inspection"` and `presence: "unknown-inspection"`. Their
executable `found` values are `null`; no supported harness is reported
`absent` merely because the platform lacks an inspection table. A report-level
note states that harnesses are unknown rather than absent.

## Non-goals

Harness detection answers only what is installed on this machine and where
configuration lives. It does not list launchable providers or models (that is
session capability inventory), does not read MCP server registrations, does
not verify sign-in or service access, and does not write or authorize any
configuration change.
