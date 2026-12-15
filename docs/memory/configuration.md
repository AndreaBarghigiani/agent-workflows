# Native Basic Memory project configuration

Setup installs `setup-basic-memory` and records the reviewed vault routing in a
managed `AGENTS.md` block. The agent uses its client's native MCP connection;
this library does not implement a memory transport, file backend, queue,
replay system or hook.

## Files

- `AGENTS.md`: the managed `<!-- agent-workflows:memory:start/end -->` block
  carries the short memory policy and the reviewed vault routing —
  `write_project`, `search_projects` and `related_projects` — so every
  checkout and fresh worktree has the routing from the first prompt.
- `.agents/skills/`: `setup-basic-memory` from this library. Basic Memory's own
  skills are [installed from upstream](upstream-skills.md), not by this setup.

A consumer set up before the tracked block keeps the legacy v2 layout:
`.agents/memory/config.toml` (reviewed input), the generated
`.agents/memory/config.md` the agent reads, and a short `AGENTS.md` pointer.
The [migration guide](migration.md) moves a v2 consumer to the tracked block
non-destructively.

Memory setup uses the same installation preflight as the selected workflow
refresh. It removes only an exact recognized legacy worktree policy block;
customized, malformed or duplicated blocks are preserved for a reviewed edit.
The harness owns workspace binding and lifecycle; see the
[fresh checkout guidance](../worktrees.md).

Setup never stages or commits. Commit the `AGENTS.md` change so other
checkouts and fresh worktrees receive the routing; an uncommitted block is
local to this checkout. For a legacy v2 consumer the memory folder is ignored
by default unless shared with `--share-config` or a reviewed ignore edit.

## Routing input

For tracked `AGENTS.md` routing, pass the reviewed scopes on the helper:

```bash
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . \
  --write-project <vault> \
  [--search-projects <vault>,<shared>] \
  [--related-projects <other>] \
  [--claude-skills]
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --check
```

`--search-projects` defaults to the write project alone; `--related-projects`
defaults to empty. A scope is a project slug or, on Basic Memory 1.0 and
later, a `workspace/project` qualified name. The helper renders the managed
block deterministically; it refuses when a supplied routing disagrees with an
existing managed block or with a leftover v2 `config.toml` — preserve and
review an explicit edit, and never invent routing.

Use an existing Basic Memory project identity, not a guessed folder name. The
write project comes first in the default read list; related scopes are
separate and require a task-specific reason. Each client maps its configured
MCP server name to the same Basic Memory service. No `backend`, `file_root`
or NAS mount is needed.

### Public repositories and private vault names

The tracked block commits vault names into `AGENTS.md`, so on a public
repository they are public — a vault name can disclose internal projects or
clients. When that matters, choose deliberately: decline the memory
capability, or keep routing out of `AGENTS.md` with a reviewed local note
(for example an untracked file or a private instruction block) and no managed
block. A declined or locally-noted setup is a valid choice, not a failure —
never substitute an invented vault name to satisfy the check.

## Legacy v2 routing input

The reviewed v2 input is a TOML file passed once with `--portable`:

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

A memory scope is a project name or, on Basic Memory 1.0 and later, a
`workspace/project` qualified name; `project.id` stays a plain name. Setup
keeps the reviewed value as written and never rewrites one form into the
other. Different local names can use different local config inputs.

The optional `[connection]` table opts the consumer into generated
project-scope connection files for the listed clients; the endpoint and
credential reference come from the machine-local connection profile, never
from routing. See [project-scope client connections](connections.md). Without
the table nothing is rendered and behavior is unchanged. Moving v2 routing
into `AGENTS.md` refuses while `[connection]` still selects clients because
fresh worktrees still propagate that selection through the legacy `config.md`
marker chain while `config.toml` stays git-ignored — keep the legacy v2
layout until `[connection]` is removed and its generated files and ignore
entries are reconciled, or until the connection slice retires the table. Where
a preserved `config.toml` coexists with tracked `AGENTS.md` routing,
`setup_memory_connections` reads `[connection]` from `config.toml` directly
(the managed `AGENTS.md` block carries no connection marker) and falls back to a
restored generated `config.md` marker in a worktree where `config.toml` is
absent.

The optional `[claude]` table records the Claude Code auto-memory opt-out:
`auto_memory = "off"` is the only supported key and the helper appends it.
With the Claude adapter selected, setup and update reruns merge
`autoMemoryEnabled: false` into the untracked
`.claude/settings.local.json` and `--check` reports the effective setting;
without `--claude-skills` the record is inert and writes nothing. On a
tracked-routing consumer `--claude-auto-memory off` applies the same setting
directly without the table. See the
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

Both fields are required. `release` is the plain version string.
`confirmed_on` is the date the owner confirmed it, as a TOML date or a quoted
`YYYY-MM-DD` string. It shows how old the record is and never changes the
verdict. To add, change or remove the record, edit `config.toml` and rerun
setup. Only the owner supplies the value: the version in the MCP handshake
[is not the Basic Memory release](compatibility.md#server-release-identity).

`memory_preflight` uses the record when `--server-release` is absent and says
which file and date it came from. A flag wins for that run. If the two differ,
apart from a leading `v`, the output reports both and leaves the record
unchanged. A record that can't be read is reported with the reason, and the
verdict is `unknown` unless a flag is given. Setup refuses it.

`[server]` is optional: it supplies the release to `memory_preflight` runs that
omit `--server-release` during `setup-basic-memory` or Basic Memory server and
skill upgrades. Routine `update-agent-workflows` pin refreshes do not require
`[server]` to be recorded or `memory_preflight` to pass; omitting the `[server]`
table never blocks adopting or landing a pin refresh (when present, `[server]`
is still validated by setup). A tracked-routing consumer that removed its
`config.toml` has nowhere to record the release: pass `--server-release` to
`memory_preflight` instead.

**Other checkouts.** Git ignores `.agents/memory/` by default, so
`config.toml` reaches another machine or a worktree only when the project
shares it (`--share-config`). Setup also writes the release and date into the
generated `.agents/memory/config.md`, and the preflight reads them there when
`config.toml` is absent. That file travels when the project tracks it as
`memory.routing_source`: after changing the record, run
`t3_readiness --reconcile-routing-source` and commit the result. Setup with a
`--portable` file that has no `[server]` table restores the record from
`config.md` and says so. Where neither file travels, record the release again.

**Older pins.** v0.4.0, and any other pin without this feature, refuses a
`config.toml` with a `[server]` table. Update the pin first, then record the
release. To go back, see
[the rollback steps](consumer-update.md#go-back).

Once routing is configured, agents use those scopes without asking the user to
choose a project again. Pass the project explicitly on scoped tools rather than
changing or trusting the service default. Missing, contradictory or out-of-scope
routing needs clarification. Routing identifies a destination; it does not grant
permission to write. A memory note does not replace this checkout's routing.

Run from the consumer's worktree root using its reviewed library — the tracked
commands above for a fresh setup, or `--portable` for the legacy v2 layout:

```bash
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --write-project <vault>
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
connectivity. A failed check names the exact artifact — the managed `AGENTS.md`
block on a tracked consumer, or the routing file, generated instructions and
ignore entry on a legacy v2 one, plus a skill link in either — and either
prints the deterministic repair command or identifies the reviewed input
still needed (the scope flags, a `--portable` routing file or a customization
decision). A local artifact failure is not evidence about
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
[migration guide](migration.md) covers v1 consumers and the non-destructive
v2-to-tracked move.

Setup recognizes the exact previous generated v2 instructions, including the
text generated while the library vendored Basic Memory's skills, and replaces
them on a normal run. `--check` reports the stale file
by name without changing it. Other instruction edits remain customized
and require explicit review. Client connection setup is described in
[project-scope client connections](connections.md) and in the
[Codex](../codex.md), [Claude Code](../claude.md) and [OpenCode](../opencode.md)
guides, under the shared [connection reference](../../.agents/skills/setup-basic-memory/references/client-connection.md).
