# Native Basic Memory project configuration

Setup installs `setup-basic-memory` and writes the project's memory routing
into the tracked `AGENTS.md`. The agent uses its client's native MCP
connection; this library does not implement a memory transport, file backend,
queue, replay system or hook, and it generates no routing file.

## Files

- `AGENTS.md`: the managed memory block between
  `<!-- agent-workflows:memory:start -->` and
  `<!-- agent-workflows:memory:end -->`. It is the single routing source and
  travels with the repository, so every checkout and linked worktree reads the
  same routing without copying anything.
- `.agents/skills/`: `setup-basic-memory` from this library. Basic Memory's own
  skills are [installed from upstream](upstream-skills.md), not by this setup.

Memory setup uses the same installation preflight as the selected workflow
refresh. It removes only an exact recognized legacy worktree policy block;
customized, malformed or duplicated blocks are preserved for a reviewed edit.
The harness owns workspace binding and lifecycle; see the
[fresh checkout guidance](../worktrees.md). Setup never stages or commits: the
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

## Setup flags

Run from the consumer's worktree root using its reviewed library:

```bash
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . \
  --write-project example-app \
  --search-projects example-app,shared-engineering \
  --related-projects example-api,example-editor
node .agent-workflows/bin/agent-workflows.ts setup_memory --project . --check
```

| Flag | Meaning |
| --- | --- |
| `--write-project` | The scope notes are saved to. Required when the block is absent or an outdated pointer. |
| `--search-projects` | Comma-separated default read scopes. Defaults to the write scope alone. |
| `--related-projects` | Comma-separated task-specific read scopes. Defaults to none. |
| `--claude-skills` | Also link the memory capability into `.claude/skills` (only when the owner selected the Claude adapter). |
| `--check` | Verify the block and the skill links without writing. |

`--search-projects` and `--related-projects` need `--write-project`.

Use an existing Basic Memory project identity, not a guessed folder name. A
scope is a lowercase project slug (`[a-z0-9][a-z0-9-]{0,62}`) or, on Basic
Memory 1.0 and later, a `workspace/project` qualified name; setup keeps the
reviewed value as written and never rewrites one form into the other. The write
project comes first in the default read list, `search_projects` is never empty,
no scope repeats within a list, and the default and related lists are disjoint.
Related scopes are separate and require a task-specific reason. No `backend`,
`file_root` or NAS mount is needed.

Reruns are idempotent. Setup appends the block to the end of `AGENTS.md` when
none exists and replaces the text between the markers in place when one does;
rerunning with the same flags changes nothing. A rerun without flags refreshes
the memory capability link and leaves a current block alone.

Once routing is configured, agents use those scopes without asking the user to
choose a project again. Pass the project explicitly on scoped tools rather than
changing or trusting the service default. Missing, contradictory or out-of-scope
routing needs clarification. Routing identifies a destination; it does not grant
permission to write. A memory note does not replace this checkout's routing.

## What `--check` verifies

The check reads `AGENTS.md` and classifies the block:

- **current**: the block is exactly what its own three bullets generate. The
  check passes and prints the routing.
- **absent**: no block. The check fails and prints the repair command with
  `--write-project <vault>` and the optional scope flags. Setup never invents a
  vault name.
- **outdated pointer**: one of the two earlier generated blocks that pointed at
  `.agents/memory/config.md`. The check fails with the same repair command;
  setup rewrites the block when you pass the flags.
- **customized**: well-formed markers around other text. The check fails and
  asks for a reviewed migration (see the [migration guide](migration.md)); setup
  never overwrites it.
- **malformed**: a repeated or reversed marker. The check fails and names the
  file; fix the markers by hand.

When a rerun passes different scope flags than the committed block spells, the
check fails with `Memory routing block in AGENTS.md differs from the requested
routing` and prints the repair command. Skill links are checked the same way as
for a normal installation. The check does not prove MCP connectivity: verify
native project-scoped search and read-back separately, and register Basic
Memory through the [`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md)
flow. A local artifact failure is not evidence about Basic Memory connectivity.

Setup also reports, as warnings and never as failures, legacy files an earlier
version generated (`.agents/memory/` and `.agents/memory-routing.md`) and the
old `t3.json` worktree command. If the old connection record is present, setup
points out the client files to review for possible legacy Basic Memory entries.
Follow the [migration guide](migration.md) to review and remove retired files
and entries.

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
wherever vault names are private, decline the memory capability, or keep an
untracked local note with no managed block. Without the block `setup_memory
--check` and `update plan` report the missing block; that report is the
expected result, not a defect to repair by inventing a name.

## Claude Code auto memory

The helper no longer records or replays the Claude Code auto-memory opt-out.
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
