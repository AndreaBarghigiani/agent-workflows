# MCP registration discovery

`scripts/mcp_discover.ts` inventories MCP registrations for the supported
MCP clients detected on this machine. It answers which registrations exist in
project files, user files and Claude's checkout-specific sections of
`~/.claude.json`, whether stdio launch commands resolve here, and whether
referenced environment variables are set — by name only. It is exposed as
`mcp_configure discover`; the reusable library API is
[`scripts/mcp_discover.ts`](../scripts/mcp_discover.ts).

## Invocation

```sh
node .agent-workflows/bin/agent-workflows.ts mcp_configure discover [--root ROOT] [--format json|summary|machine]
```

The command uses the default consumer dispatcher path; see [dispatcher
paths](../README.md#dispatcher-paths) for the library checkout or a custom
submodule path.

`--root` selects the project checkout and defaults to `.`. `json` is the
default and prints the versioned inventory, including the harness-detection
report and the generated machine descriptor. `summary` prints a deterministic
human-readable rendering of the already-redacted inventory. `machine` prints
only the generated descriptor in the shape accepted by
`mcp_configure check --machine`.

Discovery itself writes nothing. In Bash, the machine descriptor can feed a
check without creating a file:

```sh
node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . \
  --machine <(node .agent-workflows/bin/agent-workflows.ts mcp_configure discover --root . --format machine)
```

Library callers use:

```ts
import {
  discoverMcpRegistrations,
  formatDiscoverySummary,
} from './scripts/mcp_discover.ts';

const report = discoverMcpRegistrations({ root: '.' });
const text = formatDiscoverySummary(report);
```

`discoverMcpRegistrations` accepts `platform`, `env` and `home` overrides for
fixture tests and captured environments, matching the harness-detection API.

## Inspected configuration

Discovery first runs [harness detection](harness-detection.md) and inspects
only the supported clients it reports as detected: Claude Code, Codex,
OpenCode and Antigravity. Unsupported harnesses remain visible in the nested
harness report but their registrations are outside this inventory because the
toolkit has no verified translator/parser contract for them.

| Client | Project registration files | User registration files |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `~/.claude.json` top-level `mcpServers`; when `CLAUDE_CONFIG_DIR` is set, `$CLAUDE_CONFIG_DIR/.claude.json` as an additional candidate |
| Claude Code checkout-local | none — this is user-file storage | `projects[<checkout>].mcpServers` in the same `.claude.json` files |
| Codex | `.codex/config.toml` | `$CODEX_HOME/config.toml` when `CODEX_HOME` is set, otherwise `~/.codex/config.toml` |
| OpenCode | `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, `.opencode/opencode.jsonc` | `<xdg>/opencode/opencode.json`, `<xdg>/opencode/opencode.jsonc`, plus `$OPENCODE_CONFIG` when set |
| Antigravity | `.agents/mcp_config.json` | T3 provider instance `config/mcp_config.json` files and `~/.gemini/antigravity/mcp_config.json` |

Here `<xdg>` is `$XDG_CONFIG_HOME` when non-empty and `~/.config` otherwise.
Sources use `storage: "checkout"` for files inside the checkout and
`storage: "user"` for user-machine files. Claude checkout-local entries are
therefore distinguishable from checkout-owned project files even though they
affect only this checkout.

A present file whose text or relevant section cannot be parsed is reported in
`sources` as `unknown-inspection`; absence is not conflated with a parse
failure. Individual registrations whose shape cannot be classified also use
`unknown-inspection`. Tolerant JSONC parsing mirrors the existing project
parsers.

A JSON or JSONC file whose text is empty, or contains only JSON whitespace
(space, tab, carriage return or line feed), is inspected successfully as zero
registrations and carries the diagnostic "configuration file is empty;
treating it as zero registrations". This applies to the Claude, OpenCode and
Antigravity JSON/JSONC locations in both project and user scope. Empty Codex
TOML already parses as an empty table. The JSON rule is deliberately narrow: a
byte-order mark alone is not JSON whitespace, and a JSONC file containing only
comments still contains comments, so both remain `unknown-inspection` parse
failures. Files that cannot be opened, decoded or parsed also remain
`unknown-inspection` and continue to block exact T3 duplicate analysis.
`check`, `plan` and `apply` use the same empty-file rule for project files.
Discovery lists regular files only, so a dangling symlink or a directory at a
configuration path is not a source.

## Inventory metadata and shadowing

Each registration reports name, client, scope, source, transport, disabled
state, inspection state, redacted endpoint metadata, launch-command metadata,
environment/header names, credential-reference names and a count of literal
values. Command arguments and env/header values are never emitted. Command
resolution is lexical: simple command names are checked as executable regular
files in non-empty `PATH` segments; absolute paths are checked directly;
relative paths, reference-containing commands and shell-like launch strings
are `unknown-inspection` and their raw names are hidden.
No executable is launched.

All registrations with the same client and name remain in the inventory,
including lower-precedence duplicates. Claude's documented
`checkout-local > project > user` whole-entry precedence marks lower entries
`shadowed`. Codex, OpenCode, Antigravity, and multiple same-scope layers
are reported as `overlap-unverified` when discovery cannot establish
whole-entry precedence.

## Redaction boundary

The inventory never emits environment-variable values, header values,
command arguments or URL userinfo, paths, query strings or fragments. Remote
endpoints are reduced to scheme, optional port and host classification.
JSON uses `null` for the host and the summary shows `<redacted-host>`.
This also protects private DNS names under public suffixes, which cannot
be identified reliably from local configuration alone. `check` renders
inspected registration endpoints through the same boundary: scheme, optional
port and host class remain available, while the host is `<redacted-host>`
unless the exact URL is already declared in the tracked manifest.

Executable paths follow harness detection's redaction: standard OS binary
directories literally, `<project>/.../<command>` inside the checkout, allowlisted home
binary directories or `~/.../<command>` beneath the home directory, and
`<PATH>/<command>` elsewhere. T3 Antigravity instance names remain
`<instance>` placeholders in the nested harness report and source paths.

## Generated machine descriptor

The descriptor has the shape `mcp_configure check --machine` accepts:

- `env`: all environment-variable names present in the supplied environment,
  never values;
- `executables`: launch commands from inventoried registrations that resolve
  on this machine;
- `local_config_refs`: each discovered remote registration has a report-local
  `discovered-endpoint-N` reference with its client, registration name and
  source identifier. The number is only this report's position for that remote
  registration; it is not a stable cross-machine service identity.
- `registrations`: empty, pending explicit service-to-registration bindings.

The generated descriptor supplies the same check inputs as a hand-written
descriptor with equivalent name-only facts. A manifest reference that requires
an actual endpoint or stdio command still requires an owner-reviewed descriptor
with those details. Discovery emits neither connection values nor inferred
bindings between manifest references and registered endpoints.

## Feeding the bidirectional check

`check` runs this read-only inventory itself by default and uses it to report
registrations that no manifest service maps. A captured inventory can instead
be supplied with `--inventory`; `--no-inventory` explicitly skips the
comparison.

When `--machine` is absent, `check` uses the inventory's embedded generated
machine descriptor. The inventory adds the registration-to-manifest direction:
checkout-affecting entries in project files or Claude checkout-specific user
sections can be `undeclared`; broad user-scope entries are personal machine
state and are never reported that way. Because the inventory deliberately omits
connection values, this comparison names registrations and unknowns but does
not infer that a registration matches a declaration. Confirmed mappings remain
owner-supplied `--mapping` data.

The same full inventory is the evidence input to the confirmed
manifest adoption flow documented in
[`mcp-requirements.md`](mcp-requirements.md#inventory-comparison-and-manifest-adoption).
Adoption never copies `discovered-endpoint-N` keys into
`.agents/mcp-requirements.json`: a machine-local manifest reference is derived
from the effective service ID as `<service-id>-endpoint` instead. The report-local
keys remain valid only inside the one inventory that generated them.

## Update-plan advisory

`update plan` reports what this inventory shows as an advisory `mcp` section:
a summary count near the top, an `MCP findings` section in the text, and the
same data in JSON. It covers this machine only. It writes nothing, contacts
no server, never stops the plan and never changes the exit code.

- **Manifest.** When project files or Claude's checkout-specific entries
  register servers but `.agents/mcp-requirements.json` is missing, the plan
  says how many and points to `configure-mcp`. Personal user-scope servers
  don't count. An invalid or unreadable manifest is a finding too.
- **Unreadable files.** A client file that exists but can't be read or isn't
  a regular file is named, never treated as absent. Personal user-scope files
  are included only when the consumer enabled memory.
- **Basic Memory per harness.** Only for a consumer that enabled memory: each
  detected harness is looked up by the configured `mcp_server` name,
  including its underscore/hyphen variant.

| Status | Meaning |
| --- | --- |
| `registered` | An enabled entry was found in a file the harness reads. For Claude, it isn't switched off with `/mcp`, and a project entry is approved. For Codex, a project entry is in a trusted checkout. |
| `unknown` | Everything else, with the reason in the row. |

`registered` doesn't mean the connection works: the address isn't compared,
nothing is contacted, and other filters such as Claude's `deniedMcpServers`
aren't checked.

A missing entry is `unknown`, not "not registered", because every harness can
get the connection from a place this toolkit doesn't read: T3, plugins,
account connectors or apps, or other configuration layers. Cursor, Grok,
JetBrains and Zed are always `unknown` because the toolkit reads none of their
configuration. Devin is too: it may import Claude's files, but the toolkit
can't verify that it does.

A Claude entry is also `unknown` when `CLAUDE_CONFIG_DIR` is set. In a
linked Git worktree the inventory reads Claude's effective project record
under the main checkout, and the approval check reads both local settings
files outside Windows. Workspace trust counts from either checkout's record.
A record stored only under the worktree's own path is ignored for local
entries, `/mcp` switch-offs and recorded approvals.

`finding_count` counts what the owner can act on: a manifest notice, an
unreadable file, a memory choice or server name that can't be read, or an
entry that is disabled, unapproved, untrusted or malformed. `unknown_count`
counts the `unknown` rows, so one harness can appear in both. In JSON, `state`
is `incomplete` when a client file, the manifest or the memory settings could
not be read.

A dispatcher at v0.4.0 or older has no `mcp` section, so the first report
comes from the plan run after adopting the new revision.

## Non-goals

Discovery does not write configuration, decide what belongs in a manifest,
confirm service-to-registration mappings, check authentication, contact MCP
servers, launch clients or expose live tool availability. Those remain
separate authorized steps in `configure-mcp` and client-specific verification.
