# Machine-local MCP selections

`mcp-selections.json` records MCP choices that belong to one OS account on one
machine, not to any project checkout. Its default location is
`~/.config/agent-workflows/mcp-selections.json`; when `XDG_CONFIG_HOME` is
non-empty the location is `$XDG_CONFIG_HOME/agent-workflows/mcp-selections.json`.
This is the same machine-local configuration area as
`memory-connection.toml`. The file must never be created inside a checkout or
worktree, and install and update runs never create or edit it.

The normative schema is [`mcp-selections.schema.json`](mcp-selections.schema.json);
[`scripts/mcp_selections.ts`](../scripts/mcp_selections.ts) implements the
validated reader and atomic writer. Reading an absent file yields the empty
versioned document in memory only — it does not create the file. A malformed or
unsupported file is preserved and reported for owner review.

## Versioned root document

Schema version 3 is a JSON object with exactly these fields:

```json
{
  "version": 3,
  "declined": {},
  "personal": {},
  "catalog": {}
}
```

`additionalProperties` is false at every level so later tools cannot hide
unreviewed state in the file. Versions 1 and 2 remain readable for existing
machine files. Version 2 added remote personal services and the deferred `t3`
selection target. Version 3 adds catalog recipe dispositions. A future
incompatible shape requires a new `version` and reader support.

## `declined`

`declined` records undeclared checkout registrations the owner has chosen not
to adopt into `.agents/mcp-requirements.json`. Keys are stable, redaction-safe
identities:

```text
<client>/<url-encoded-registration-name>
```

For example, Claude registration `private tools` is keyed as
`claude/private%20tools`. Each value repeats the client and registration name
and records one disposition:

- `ignore` — do not propose this registration for manifest adoption again.
- `personal` — do not propose it for the project manifest; keep the choice as
  a disposition. Use the personal registration workflow to save the service
  configuration separately.

The key choice is machine-wide for that client and registration name rather
than checkout-path-specific. This prevents personal tools from being proposed
again in every worktree while avoiding machine-specific checkout paths in the
file. The schema records choices only; it does not authorize client
configuration edits.

## `catalog`

`catalog` records machine-wide dispositions for recipes in the library-known
service catalog described by [`mcp-catalog.md`](mcp-catalog.md). Version 3
supports only explicit decline:

```json
{
  "polypane": { "disposition": "declined" }
}
```

A declined catalog recipe is not offered again on this machine. The choice is
machine-wide because the selections file deliberately carries no checkout path;
the owner can still edit the file directly if they later want the offer restored.
Catalog acceptance is not stored in this section: accepted project recipes are
represented by the consumer manifest, and accepted personal recipes are
represented by `personal` entries. When confirmed catalog activation writes a
personal entry or decline into a version 1 or 2 file, the reviewed diff also
upgrades that file to version 3 and adds the required `catalog` object; a
pending activation that writes no selection performs no such upgrade.

## `personal`

`personal` declares machine-owned services that must never become project
requirements. Each entry is keyed by a service id matching
`^[a-z][a-z0-9-]*$`. A stdio entry has this shape:

```json
{
  "type": "stdio",
  "command": ["/machine/path/to/application", "--mcp"],
  "clients": {
    "claude": { "args": ["--client=claude-code"] },
    "codex": { "args": ["--client=codex"] }
  }
}
```

- `command` is the non-empty resolved executable command and shared arguments
  for this machine.
- `clients` names at least one supported target. Each client carries its
  ordered additional `args`, empty when the shared command is sufficient.

Schema version 2 also accepts remote services, including OAuth services such
as Paper Remote:

```json
{
  "type": "remote",
  "url": "https://paper.example.test/mcp",
  "auth": { "mechanism": "oauth" },
  "clients": {
    "claude": { "args": [] },
    "t3": { "args": [] }
  }
}
```

For a remote service there is no executable argv; per-client `args` are retained
in the versioned machine selection for targets such as T3 but are not inserted
into URL registrations. Remote `auth` may be `{"mechanism":"oauth"}` or an API-key credential-name
reference such as
`{"mechanism":"api-key","credential_ref":"PAPER_API_TOKEN"}`. The reference is
an environment-variable name only; credential values never belong in this file.
OAuth is interactive in the owning client after registration.

Checkout clients are `claude`, `codex`, `opencode`, and `antigravity`. Schema
version 2 also accepts `t3` as a machine-local selection target. `configure-mcp`
persists that choice and, when `t3` is selected alone, folds validated personal
services into the same project-scoped offline check, plan, verify and recovery
flow as manifest services. Those T3 actions remain redacted and agent-led through
T3 tools; the helper writes no T3 project settings. A personal service whose only
target is T3 produces no checkout-client writes.

Because this file is machine-local, command paths, endpoints, and arguments may
differ between machines. They still must never be copied into a project
manifest or tracked client file.

## Checkout registration boundary

`configure-mcp check` classifies personal services separately from manifest
services. `configure-mcp plan` emits personal entries as redacted native-shaped
placeholders plus a digest; the machine-local command, endpoint, and arguments
are materialized only while executing a confirmed plan. Rebuilding after a
selection edit produces a stale-plan refusal rather than silently applying the
old shape.

Generated personal registrations are checkout-managed only when every affected
project file is inside git and covered by `.gitignore`. The helper writes
neither tracked client files nor unignored files inside git, and refuses when
the ignore boundary cannot be verified. Relevant generated paths are:

```gitignore
/.mcp.json
/.codex/config.toml
/opencode.json
/.agents/mcp_config.json
/.claude/settings.local.json
/.agents/mcp-personal.json
```

`.agents/mcp-personal.json` is the checkout-local ownership record. It records
only the client/service key, registration name, and digest of the generated
entry — no command, endpoint, argument, or credential value. A same-name entry
that does not match the recorded generated digest is treated as hand-edited and
preserved. A clean recorded entry may be regenerated when the machine-local
selection changes. Reapplying a confirmed plan is a no-op, and a fresh ignored
worktree regenerates the same native entries solely from the machine-local
selections file.

## Write boundary

`configure-mcp` may update `declined` or `catalog` only after the owner
explicitly confirms per-entry choices and reviews the exact JSON diff. It never
infers choices from tools visible in a session. Manifest adoption leaves
`personal` unchanged. Confirmed catalog activation may write `personal` entries
and schema-v3 `catalog` declines through the bounded flow in
[`mcp-catalog.md`](mcp-catalog.md). Reads and writes use synthetic fixture homes
in tests, never the owner's real selections file.
