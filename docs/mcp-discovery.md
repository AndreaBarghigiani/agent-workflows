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
node bin/agent-workflows.ts mcp_configure discover [--root ROOT] [--format json|summary|machine]
node scripts/mcp_configure.ts discover [--root ROOT] [--format json|summary|machine]
node scripts/mcp_discover.ts [--root ROOT] [--format json|summary|machine]
```

`--root` selects the project checkout and defaults to `.`. `json` is the
default and prints the versioned inventory, including the harness-detection
report and the generated machine descriptor. `summary` prints a deterministic
human-readable rendering of the already-redacted inventory. `machine` prints
only the generated descriptor in the shape accepted by
`mcp_configure check --machine`.

Discovery itself writes nothing. In Bash, the machine descriptor can feed a
check without creating a file:

```sh
node bin/agent-workflows.ts mcp_configure check --root . \
  --machine <(node bin/agent-workflows.ts mcp_configure discover --root . --format machine)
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

`update plan` uses the same inventory, plus the manifest loader used by
`mcp_configure check`, for an advisory `mcp` section. The section is local
evidence only: it writes nothing, contacts no server, never becomes a stop
and never changes the plan's exit code. Its text rendering has a titled
`MCP findings` section and a summary count; JSON carries the same data under
the top-level `mcp` key. Both forms say that only this machine was inspected.

The manifest finding follows the same ownership boundary as the
registration-to-manifest comparison: project-file registrations and Claude
checkout-specific entries count as checkout-affecting, while broad user-scope
entries remain personal machine state. When checkout-affecting registrations
exist but `.agents/mcp-requirements.json` is absent, the plan emits one
notice pointing the owner to `configure-mcp`. It does not create the
manifest.

For a memory-enabled consumer, the plan reads the configured `mcp_server`
name from `.agents/memory/config.toml` and accepts the exact name plus the
underscore/hyphen spelling variant used by different clients. Each detected
harness is classified as follows:

| Harness | No clean matching registration in the inventory | Clean matching registration found |
| --- | --- | --- |
| Claude Code, Codex | `not registered` — their documented project/user registration sources are inventoried | `registered` when the entry is enabled, effective and inspectable |
| OpenCode | `unknown` — ancestor, system, managed or runtime configuration is outside this inventory | `registered` under the same entry conditions |
| Antigravity | `unknown` — T3 may expose a server outside project and instance files | `registered` under the same entry conditions |
| Devin | `unknown` — T3, Devin-owned scopes, imports, cloud and plugin sources are outside the inventory | `registered` only when the clean match is in the observed shared Claude project import `.mcp.json` or the documented `~/.claude.json` import; the import itself remains unverified |
| Cursor, Grok, JetBrains, Zed | `unknown` — the toolkit has no verified registration parser/inventory for them | not applicable; no registration claim is made |

A disabled entry, a shadowed entry, an entry whose shape is unknown, and an
entry in an unreadable source never count as a clean registration. An
unreadable source makes that harness `unknown` even when another source has
a readable partial answer. `registered` means configuration was found; it
never means the server was contacted, credentials are present, import or
precedence is effective at runtime, or the memory tools work.

For a memory-declined consumer, or a consumer with no recorded memory
choice, the plan emits no per-harness memory rows. Unsupported platforms and
unexpected inspection failures are represented inside the section as
`could-not-be-checked`; they do not replace the plan with an error. A pinned
dispatcher at v0.4.0 or older predates the section entirely, so the first
pre-update plan cannot provide it; the update procedure treats that as
unavailable and uses the post-adoption rerun from the new pin.

## Non-goals

Discovery does not write configuration, decide what belongs in a manifest,
confirm service-to-registration mappings, check authentication, contact MCP
servers, launch clients or expose live tool availability. Those remain
separate authorized steps in `configure-mcp` and client-specific verification.
