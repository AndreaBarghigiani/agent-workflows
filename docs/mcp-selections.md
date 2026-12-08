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

Schema version 1 is a JSON object with exactly these fields:

```json
{
  "version": 1,
  "declined": {},
  "personal": {}
}
```

`additionalProperties` is false at every level so later tools cannot hide
unreviewed state in the file. A future incompatible shape requires a new
`version` and reader support.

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
  evidence for the later personal-services implementation, which owns any
  actual personal-service write.

The key choice is machine-wide for that client and registration name rather
than checkout-path-specific. This prevents personal tools from being proposed
again in every worktree while avoiding machine-specific checkout paths in the
file. The schema records choices only; it does not authorize client
configuration edits.

## `personal`

`personal` defines the schema shape used by the later personal-services
implementation. Manifest adoption in this slice never populates it.

Each entry is keyed by a service id matching `^[a-z][a-z0-9-]*$` and has this
shape:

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

- `type` is `stdio` in schema version 1.
- `command` is the non-empty resolved executable command and shared arguments
  for this machine.
- `clients` names at least one supported client. Each client carries its
  ordered additional `args`, empty when the shared command is sufficient.

Because this file is machine-local, command paths and arguments may differ
between machines. They still must never be copied into a project manifest or
tracked client file. Credential values do not belong in this file; where a
service needs credentials, later personal-service machinery must reference
credential names through the owning client's native mechanism.

## Write boundary

`configure-mcp` may update `declined` only after the owner explicitly confirms
per-entry choices and reviews the exact JSON diff. It never infers choices from
tools visible in a session. The personal-services slice owns populating
`personal`; manifest adoption leaves that section unchanged. Reads and writes
use synthetic fixture homes in tests, never the owner's real selections file.
