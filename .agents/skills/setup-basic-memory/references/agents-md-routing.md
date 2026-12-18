# Review and edit the AGENTS.md memory routing

The tracked root `AGENTS.md` carries one short managed block that names where
Basic Memory notes go. It is the single routing source: every checkout and
linked worktree reads the same committed text, nothing is generated, copied or
ignored, and no command writes it. This skill guides the edit; the owner
reviews and commits it. The installer only links this skill, and `update plan`
only notes a missing or outdated block.

## The block

```markdown
<!-- agent-workflows:memory:start -->
## Development memory

Save project decisions, findings, and handoffs to Basic Memory rather than client-native memory. Pass `project` explicitly on every scoped Basic Memory MCP call; do not rely on or change the service's default project. Use `search_projects` for default reads and `related_projects` only for a task-specific reason; routing identifies the destination and does not authorize writes. If Basic Memory is unavailable, report the note as unsaved in the handoff and do not fall back to client-native memory.

- `write_project`: `example-app`
- `search_projects`: `example-app`, `shared-engineering`
- `related_projects`: `example-api`, `example-editor`
<!-- agent-workflows:memory:end -->
```

The same text is in the [example file](../../../../docs/memory/examples/consumer-AGENTS.md.example).
Each scope is in backticks and a list is joined with `, `. An empty
`related_projects` is the literal `(none)`. The block holds no server name,
endpoint, credential or client setting.

## Scopes

- `write_project`: where notes are saved.
- `search_projects`: default read scopes, the write scope first and never empty.
- `related_projects`: task-specific read scopes, disjoint from the defaults, or
  `(none)`. Use one only with a task-specific reason.

A scope is an existing lowercase Basic Memory project slug
(`[a-z0-9][a-z0-9-]{0,62}`) or, on Basic Memory 1.0 and later, a
`workspace/project` qualified name, kept exactly as the owner gives it. No scope
repeats within a list. Never guess a project from the checkout directory, a
service default, a project list or another client's setting, and never infer
that a scope grants write access: the owner names every scope, and routing
identifies a destination without authorizing a write.

## Edit procedure

1. Read the whole tracked `AGENTS.md` and decide which case applies:
   - **No block:** append the block after the existing content with one blank
     line before it.
   - **Block in the shipped format (current):** it fits as is. Change only the
     scopes the owner asks to change.
   - **Outdated pointer** to the removed `.agents/memory/config.md`: replace the
     whole block between the markers with the block above, using the scopes
     from the owner or the old `.agents/memory/config.toml` `[memory]` table.
   - **Customized block** (reviewed text between valid markers): preserve the
     owner's intent. Keep their wording, and only add what is missing: the three
     scopes, the instruction to pass `project` explicitly on every scoped call,
     the statement that routing does not authorize writes, and the unsaved-note
     handoff rule. Show the diff and let the owner decide.
   - **Malformed markers** (repeated or reversed): stop and ask; fix by hand.
2. Show the proposed diff to the owner and edit only after they accept. Do not
   stage or commit.
3. Read the file back and check the three bullets and that exactly one start
   and one end marker remain. Report this local check separately from MCP
   access.

An existing reviewed block from an earlier release in the shipped format needs
no change; nothing re-renders or rewrites it. Leave the old `.agents/memory/`
files for [the migration guide](../../../../docs/memory/migration.md); they are
never read.

## Public repositories and private vault names

The block commits vault names to the repository. In a public repository, or
wherever vault names are private, omit the block, decline the capability, or
keep an untracked local note (for example an ignored `AGENTS.local.md`) instead
of committing names. Without a block, `update plan` notes it once; that note is
expected, not a defect to repair by inventing a name.
