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
`MCP findings` section and a summary such as `mcp findings: 1 to review,
3 unknown (this machine only)`; JSON carries the same data under the
top-level `mcp` key as `finding_count` and `unknown_count`. Both forms say
that only this machine was inspected.

The manifest finding follows the same ownership boundary as the
registration-to-manifest comparison: project-file registrations and Claude
checkout-specific entries count as checkout-affecting, while broad user-scope
entries remain personal machine state. When checkout-affecting registrations
exist but `.agents/mcp-requirements.json` is absent, the plan emits one
notice after counting each distinct service name once. If every registration
is a Claude checkout-local entry, it says that the state is in this machine's
Claude user file for this checkout. The notice points the owner to
`configure-mcp` after the install refresh, names no server and does not
create the manifest. An invalid manifest is a review finding; a manifest
path that is absent is `missing`, while one that cannot be read or is not a
regular file is `could-not-be-checked`.

For a memory-enabled consumer, the plan reads the configured `mcp_server`
name from `.agents/memory/config.toml` and accepts the exact name plus the
underscore/hyphen spelling variant used by different clients. The configured
name is printed only when it is a plain name made of letters, digits, `.`,
`_` and `-`; otherwise the section says that it is not usable without
echoing it. Matching compares names only, never endpoint or command targets,
and the section says so once. Each harness row also reports
`inspected_match` as `found`, `disabled` or `none`, with a plain-language
reason.

| Harness | No clean matching registration in the inventory | Clean matching registration found |
| --- | --- | --- |
| Claude Code | always `unknown`: plugins, account connectors, managed and runtime settings are outside this inventory | `registered` only when the enabled, effective and inspectable entry is approved as required for its scope |
| Codex | `not registered` only when every inventoried Codex source was absent or read, no T3 evidence exists, and no system, managed or profile layer was observed; otherwise `unknown` | `registered` under the same source and layer conditions |
| OpenCode | `unknown` — ancestor, system, managed or runtime configuration is outside this inventory | `registered` when the entry is enabled, effective and inspectable |
| Antigravity | `unknown` — runtime configuration may expose a server outside project and instance files; T3 is named when evidence exists | `registered` when the entry is enabled, effective and inspectable |
| Devin | always `unknown` — Devin-owned scopes, imports, cloud and plugin sources are outside the inventory; a Claude file Devin may import is named only as a possibility, and T3 is named only when evidence exists | no registration claim is made |
| Cursor, Grok, JetBrains, Zed | `unknown` — the toolkit has no verified registration parser/inventory for them | not applicable; no registration claim is made |

T3 evidence means a `.t3` directory in the inspected home or a recorded
enabled T3 choice for the project. It is named only when one of those
inputs is present.

A disabled entry, a shadowed entry, an entry whose shape or precedence is
unknown, and an entry in an unreadable source never count as a clean
registration. Claude project-scope approval follows the documented layers:
`disabledMcpjsonServers` rejects the entry; `enabledMcpjsonServers` or
`enableAllProjectMcpServers` in user, managed or untracked local settings
approves it; committed project settings count only when workspace trust is
recorded; an interactive approval recorded for the checkout also counts.
Pending, rejected, unverified and trust-dependent approvals are `unknown`
review findings. A Codex entry present only in `.codex/config.toml` is
`unknown` until the user configuration records this checkout as trusted.
Any source error other than a clean `ENOENT` absence counts as unreadable,
and a directory, FIFO or other non-regular file is never opened as a source.
An unreadable checkout-affecting source makes the checkout registration
count null, suppresses the clean “no gaps” line and is a review finding even
for a memory-declined consumer. The affected harness row is `unknown`.
`finding_count` covers the manifest notice, an invalid or unreadable
manifest/source, a rejected, unapproved, untrusted or disabled entry, and
`not registered`. `unknown_count` covers rows that remain unknown only
because T3 or an unread or uninventoried layer stands in the way; the two
counts measure different things and are not a partition.

For a memory-declined consumer, or a consumer with no recorded memory
choice, the plan emits no per-harness memory rows. A memory-enabled consumer
with no detected harness gets one compact line saying so. Unsupported
platforms and unexpected inspection failures are represented inside the
section as `could-not-be-checked`; they do not replace the plan with an
error. `registered` means configuration was found; it never means the server
was contacted, credentials are present, import or precedence is effective at
runtime, or the memory tools work. A pinned dispatcher at v0.4.0 or older
predates the section entirely, so the first pre-update plan cannot provide
it; the update procedure treats that as unavailable and uses the
post-adoption rerun from the new pin.

## Non-goals

Discovery does not write configuration, decide what belongs in a manifest,
confirm service-to-registration mappings, check authentication, contact MCP
servers, launch clients or expose live tool availability. Those remain
separate authorized steps in `configure-mcp` and client-specific verification.
