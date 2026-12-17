# Native Basic Memory project configuration

The installer links `setup-basic-memory` for an enabled choice, and that skill
guides a reviewed edit of the project's memory routing in the tracked
`AGENTS.md`. The agent uses its client's native MCP connection; this library
does not implement a memory transport, file backend, queue, replay system or
hook, generates no routing file and ships no command that writes the routing.

## Files

- `AGENTS.md`: the managed memory block between
  `<!-- agent-workflows:memory:start -->` and
  `<!-- agent-workflows:memory:end -->`. It is the single routing source and
  travels with the repository, so every checkout and linked worktree reads the
  same routing without copying anything.
- `.agents/skills/`: `setup-basic-memory` from this library, linked (and with
  `--claude-skills` mirrored into `.claude/skills`) by the normal installer
  like any other toolkit skill. Basic Memory's own skills are
  [installed from upstream](upstream-skills.md), not by this setup.

The installer applies the same preflight as the selected workflow refresh: it
removes only an exact recognized legacy worktree policy block, and customized,
malformed or duplicated blocks are preserved for a reviewed edit. The harness
owns workspace binding and lifecycle; see the
[fresh checkout guidance](../worktrees.md). Nothing here stages or commits: the
`AGENTS.md` change stays visible to Git for the owner to review and commit.

## The managed block

```markdown
<!-- agent-workflows:memory:start -->
## Development memory

Save project decisions, findings, and handoffs to Basic Memory rather than client-native memory. Pass `project` explicitly on every scoped Basic Memory MCP call; do not rely on or change the service's default project. Use `search_projects` for default reads and `related_projects` only for a task-specific reason; routing identifies the destination and does not authorize writes. If Basic Memory is unavailable, report the note as unsaved in the handoff and do not fall back to client-native memory.

- `write_project`: `example-app`
- `search_projects`: `example-app`, `shared-engineering`
- `related_projects`: `example-api`, `example-editor`
<!-- agent-workflows:memory:end -->
```

The same text is in the [example file](examples/consumer-AGENTS.md.example).
Each scope is rendered in backticks and a list is joined with `, `. An empty
`related_projects` is rendered as the literal `(none)`, so a vault named `none`
stays unambiguous. The block holds no server name, endpoint, credential or
client setting.

## Editing the routing

Enable memory with the installer, from the consumer's worktree root and its
reviewed library:

```bash
node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled
node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled --check
```

Add `--claude-skills` when the owner selected the Claude adapter. Then the
`setup-basic-memory` skill guides the `AGENTS.md` edit; its
[routing reference](../../.agents/skills/setup-basic-memory/references/agents-md-routing.md)
holds the procedure for each case: no block, a block in the shipped format, an
outdated pointer, a customized block and malformed markers. The skill, not a
command, applies the edit after the owner reviews the diff.

Use an existing Basic Memory project identity, not a guessed folder name. A
scope is a lowercase project slug (`[a-z0-9][a-z0-9-]{0,62}`) or, on Basic
Memory 1.0 and later, a `workspace/project` qualified name; keep the reviewed
value as written and never rewrite one form into the other. The write project
comes first in the default read list, `search_projects` is never empty, no
scope repeats within a list, and the default and related lists are disjoint.
Related scopes are separate and require a task-specific reason. No `backend`,
`file_root` or NAS mount is needed.

An existing reviewed block in this format needs no change; nothing re-renders
or rewrites it. Once routing is configured, agents use those scopes without
asking the user to choose a project again. Pass `project` explicitly on every
scoped tool call rather than changing or trusting the service default. Missing,
contradictory or out-of-scope routing needs clarification. Routing identifies a
destination; it does not grant permission to write. A memory note does not
replace this checkout's routing.

## What the checks verify

`install --check` verifies the skill links like any other toolkit link and
names the exact missing, stale or conflicting one with its repair command. It
never reads or judges the routing block. `update plan` is read-only and only
notes, never stops on:

- **no block**: a short note pointing to the `setup-basic-memory` skill, expected
  in a public repository or with a local note;
- **outdated pointer**: the earlier generated block that points at
  `.agents/memory/config.md`;
- **unpaired marker**: a start or end marker without its partner, for the owner
  to fix by hand;
- legacy files, a `t3.json` command naming a retired setup command (`setup_memory`,
  `setup_memory_connections` or `setup_antigravity_mcp`), an old
  capture hook or lifecycle instruction (see the [migration guide](migration.md)).

A current or customized block gets no note and no edit: the text is the
owner's. Whether the block is current is a read of `AGENTS.md`. None of
this proves MCP connectivity: verify native project-scoped search and
read-back separately, and register Basic Memory through the
[`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md) flow. A local
artifact result is not evidence about Basic Memory connectivity.

## Server release

`memory_preflight` takes the Basic Memory server release only from its
`--server-release` flag. Read the release on the service host, then pass it:

```bash
node .agent-workflows/bin/agent-workflows.ts memory_preflight --project . --server-release 1.0.0
```

The version in the MCP handshake
[is not the Basic Memory release](compatibility.md#server-release-identity),
and nothing is recorded in the repository. Without the flag the verdict is
`unknown`. Routine `update-agent-workflows` pin refreshes do not require
`memory_preflight` to pass.

## Public repositories and private vault names

The block commits the vault names to the repository. In a public repository, or
wherever vault names are private, omit the block and decline the memory
capability, or keep an untracked local note with no managed block. Without the
block `update plan` notes it once; that note is the expected result, not a
defect to repair by inventing a name.

## Claude Code auto memory

This library no longer records or replays the Claude Code auto-memory opt-out.
Set `autoMemoryEnabled: false` directly in the Claude settings; see the
[Claude Code guide](../claude.md#claude-auto-memory) for the files, precedence
and the session-level override.

Custom configuration and policy are preserved for a reviewed edit rather than
silently overwritten. Existing issue skills and local overrides stay selected.
Workflow adoption and the optional memory choice are described by
[`setup-agent-workflows`](../../.agents/skills/setup-agent-workflows/SKILL.md);
memory can also be added later with
[`setup-basic-memory`](../../.agents/skills/setup-basic-memory/SKILL.md). The
[migration guide](migration.md) covers v1 consumers and consumers that still
carry the earlier `.agents/memory/` routing. Client setup is described in the
[Codex](../codex.md), [Claude Code](../claude.md) and [OpenCode](../opencode.md)
guides, under the shared [connection
reference](../../.agents/skills/setup-basic-memory/references/client-connection.md).
