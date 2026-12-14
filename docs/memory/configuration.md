# Native Basic Memory project configuration

Setup installs `setup-basic-memory` and writes local routing instructions. The agent
uses its client's native MCP connection; this library does not implement a
memory transport, file backend, queue, replay system or hook.

## Files

- `.agents/memory/config.toml`: reviewed project routing, schema version 2.
- `.agents/memory/config.md`: generated instructions the agent reads.
- `AGENTS.md`: a short reference to that file.
- `.agents/skills/`: `setup-basic-memory` from this library. Basic Memory's own
  skills are [installed from upstream](upstream-skills.md), not by this setup.

Memory setup uses the same installation preflight as the selected workflow
refresh. It removes only an exact recognized legacy worktree policy block;
customized, malformed or duplicated blocks are preserved for a reviewed edit.
The harness owns workspace binding and lifecycle; see the
[fresh checkout guidance](../worktrees.md).

The memory folder is ignored by default. The user can choose to share its
configuration using `--share-config` or a reviewed ignore edit. Setup never stages
or commits. Existing tracked instruction and ignore changes remain visible to Git.

## Routing input

```toml
schema_version = 2

[project]
id = "example-app"

[memory]
write_project = "example-app"
search_projects = ["example-app", "shared-engineering"]
related_projects = ["example-api", "example-editor"]
mcp_server = "basic_memory"

# Optional: generate git-ignored project-scope client connections (opt-in).
# [connection]
# clients = ["claude", "codex", "opencode"]

# Optional: owner-reviewed record of the confirmed server release.
# [server]
# release = "1.0.0"
# confirmed_on = 2026-11-16

# Optional: Claude Code auto-memory opt-out recorded by
# `setup_memory --claude-skills --claude-auto-memory off` (opt-in; the
# helper appends this table itself — do not hand-edit other keys).
# [claude]
# auto_memory = "off"
```

Use an existing Basic Memory project identity, not a guessed folder name. A
memory scope is a project name or, on Basic Memory 1.0 and later, a
`workspace/project` qualified name; `project.id` stays a plain name. Setup
keeps the reviewed value as written and never rewrites one form into the other. The
write project comes first in the default read list; related scopes are separate
and require a task-specific reason. Each client maps its configured MCP server
name to the same Basic Memory service. Different local names can use different
local config inputs. No `backend`, `file_root` or NAS mount is needed.

The optional `[connection]` table opts the consumer into generated
project-scope connection files for the listed clients; the endpoint and
credential reference come from the machine-local connection profile, never
from routing. See [project-scope client connections](connections.md). Without
the table nothing is rendered and behavior is unchanged.

The optional `[claude]` table records the Claude Code auto-memory opt-out:
`auto_memory = "off"` is the only supported key and the helper appends it.
With the Claude adapter selected, setup and update reruns merge
`autoMemoryEnabled: false` into the untracked
`.claude/settings.local.json` and `--check` reports the effective setting;
without `--claude-skills` the record is inert and writes nothing. See the
[Claude Code guide](../claude.md#claude-auto-memory) for precedence,
refusals, and the session-level override.

## Recording the server release

After confirming the Basic Memory server release on the service host, the
owner may record that reviewed value in `.agents/memory/config.toml`:

```toml
[server]
release = "1.0.0"
confirmed_on = 2026-11-16
```

`release` is the plain server version string and `confirmed_on` is the real
calendar date on which the owner confirmed it. A TOML local date is preferred;
a quoted `YYYY-MM-DD` string is accepted. The date is provenance, not a
freshness check: an old date does not change the compatibility verdict. Both
fields are required, and the table has no other keys. An invalid record is a
reviewed-input error naming the field; it is never treated as an unknown
server.

The version in the MCP handshake is not the Basic Memory server release.
Agents must not fill in, replace, or infer this record from the handshake,
tool list, project names, or a guess. Recording or changing it is an
owner-reviewed edit to `config.toml`; no new setup flag or configuration file
is needed.

Version compatibility: a library pinned at v0.4.0 validates routing strictly
and refuses the unknown `[server]` table before setup or checks. Record it only
after the consumer's pin includes this feature. Before rolling the library
back to v0.4.0, remove the table; otherwise the older helper refuses the
routing.

`memory_preflight` uses this record when `--server-release` is absent. An
explicit owner-supplied flag wins for that run, after normalizing an optional
leading `v`; when the two differ the output reports both and leaves the
record unchanged. With neither a record nor a flag, the release remains
unknown.

Setup regenerates the routing instructions when the record is added, changed
or removed. When present, the generated `.agents/memory/config.md` carries the
same release and date in human-readable text and in a helper-owned marker.
Because `.agents/memory/` is ignored by default, `config.toml` reaches another
machine or worktree only when the consumer deliberately shares configuration
(`--share-config` or a reviewed ignore edit). The generated `config.md` can
travel further when the consumer tracks it as `memory.routing_source`; where
`config.toml` is absent, preflight reads the generated marker and portable
setup input that omits `[server]` restores the record into the new local
`config.toml`. If neither file travels, the record does not travel and must
be recorded again after a fresh owner review.

Once routing is configured, agents use those scopes without asking the user to
choose a project again. Pass the project explicitly on scoped tools rather than
changing or trusting the service default. Missing, contradictory or out-of-scope
routing needs clarification. Routing identifies a destination; it does not grant
permission to write. A memory note does not replace this checkout's routing.

Run from the consumer's worktree root using its reviewed library:

```bash
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --portable <reviewed-config.toml>
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --check
```

This helper installs `setup-basic-memory`. It does not install Basic Memory's
own skills; follow [installing Basic Memory's skills](upstream-skills.md) after
setup. Workflow adoption and the optional memory choice are described by
[`setup-agent-workflows`](../../.agents/skills/setup-agent-workflows/SKILL.md);
memory can also be added later with
[`setup-basic-memory`](../../.agents/skills/setup-basic-memory/SKILL.md).

The check prints routing and verifies artifacts/links; it does not prove MCP
connectivity. A failed check names the exact artifact — the routing file, the
generated instructions, the managed `AGENTS.md` block, the ignore entry or a
skill link — and either prints the deterministic repair command or identifies
the reviewed input still needed (a `--portable` routing file or a
customization decision). A local artifact failure is not evidence about
Basic Memory connectivity. Verify native project-scoped search and read-back
separately. Without the `[connection]` opt-in, setup
does not change client connections, credentials, hooks or remote server data;
with it, setup renders only the git-ignored project-scope files described in
[connections](connections.md) — never home-folder configuration.

Custom configuration and policy are preserved for a reviewed edit rather than
silently overwritten. Existing issue skills and local overrides stay selected.
Each worktree has its own local configuration; cloning Git does not configure its
client connection. For an opted-in consumer the worktree setup action renders
the connection files from the machine profile; see
[project-scope client connections](connections.md). The
[migration guide](migration.md) covers v1 consumers.

Setup recognizes the exact previous generated v2 instructions, including the
text generated while the library vendored Basic Memory's skills, and replaces
them on a normal run. `--check` reports the stale file
by name without changing it. Other instruction edits remain customized
and require explicit review. Client connection setup is described in
[project-scope client connections](connections.md) and in the
[Codex](../codex.md), [Claude Code](../claude.md) and [OpenCode](../opencode.md)
guides, under the shared [connection reference](../../.agents/skills/setup-basic-memory/references/client-connection.md).
