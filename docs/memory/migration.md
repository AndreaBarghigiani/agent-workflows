# Migrate from custom checkpoints to native Basic Memory

This guide covers migrating a consumer from `.agents/memory/` routing and
generated connection entries to tracked `AGENTS.md` routing and T3-first
[`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md) registration
(with vendor-native client CLIs outside T3). Basic Memory's own skills are
[installed from upstream](upstream-skills.md) by each project. Existing
consumers do not update themselves, and their shared notes are preserved.
Consumers upgrading from an older `--skills`-based install or the retired
`workflow-memory` / `memory_lifecycle.py` custom-checkpoint stack can follow
the dedicated sections below.

## Align an existing consumer (about two minutes)

A consumer that still carries the earlier `.agents/memory/` routing, its
generated connection entries or `memory.routing_source` aligns with the tracked
`AGENTS.md` model in seven steps. Nothing is copied into worktrees afterwards: the
routing travels with the repository.

1. From the consumer root with the new pin, link the memory setup skill with the
   normal installer, then use that skill to write the tracked block. Copy the
   three scopes out of the old `.agents/memory/config.toml` `[memory]` table
   (never infer them) and follow the skill's
   [routing reference](../../.agents/skills/setup-basic-memory/references/agents-md-routing.md):

   ```bash
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled
   ```

   Add `--claude-skills` if the consumer uses it, and `--codex-agents` if the
   consumer installs Codex agent profiles. There is no memory setup
   command; the owner reviews and commits the `AGENTS.md` change. An existing
   block already in the shipped format needs no edit, and a customized one is
   preserved.
2. Remove `.agents/memory/` and `.agents/memory-routing.md` after review; they are
   no longer read. Review and remove any Basic Memory entry the old connection
   stack generated in `.mcp.json`, `.codex/config.toml` and `opencode.json`, and
   the stale `/.agents/memory/`, `/.agents/memory-routing.md`, `/.mcp.json`,
   `/.codex/config.toml`, `/opencode.json` and `/.agents/memory/connections.json`
   lines in `.gitignore` when nothing else needs them.
3. Drop `memory.routing_source` from `.agent-workflows-t3.json` (leave
   `"memory": {}`). Remove the legacy `enabled` key too if present. The
   planner and readiness checks flag an old routing source.
4. Remove `setup_memory_connections`, `setup_memory` and `setup_antigravity_mcp`
   from the `t3.json` worktree setup command; all three commands are gone.
   If the action is already registered, edit its command in T3 project settings
   under **Actions** to remove those steps there too. Preserve other steps. Capture
   the effective action list again and run `t3_readiness --check` with
   `--registration-evidence` to confirm the correction.
5. For T3-enabled consumers, refresh the tracked Node launcher in the same
   change as the manifest. Review the diff against the new pin's template:

   ```bash
   git diff --no-index -- .agent-workflows-t3.mjs .agent-workflows/scripts/t3_bootstrap.mjs
   ```

   If the launcher is the old generated copy, replace it with the pinned
   template:

   ```bash
   cp .agent-workflows/scripts/t3_bootstrap.mjs .agent-workflows-t3.mjs
   ```

   Review any customizations before replacing the launcher. If the launcher is
   missing, use `t3_readiness --project . --configure-action` after committing
   the pin. Commit the reviewed launcher, manifest and action changes together.
   The old launcher requires `routing_source`; `--configure-action` preserves
   existing launchers whose contents differ from the template.
6. Register Basic Memory in T3 (project scope) with the
   [`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md) flow; outside T3
   use the client's own CLI.
7. Run `install --check` and `t3_readiness --check`; both pass:

   ```bash
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled --check
   node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --check
   ```

   Read the `AGENTS.md` block back; the install check never judges it.

Leftover legacy files and commands are reported as notes by `update plan`; it
never reads their routing and never edits or deletes them. Claude auto memory is
no longer recorded or replayed: set `autoMemoryEnabled: false` in
the Claude settings yourself ([guide](../claude.md#claude-auto-memory)).

## Migrate from --skills-based installations

Consumers installed with the removed `--skills` option (or any other per-skill
selection) migrate to the versioned toolkit model. The accepted model gives
every consumer the standard toolkit derived from its pinned library version,
with Basic Memory included only when enabled; there is no consumer
skill-selection manifest.

1. Never rerun the old command shape. `install.ts` rejects `--skills` with
   exit status 1 and this guidance:

   > --skills was removed: consumers install the standard toolkit derived from
   > the pinned library version instead of a skill selection. Rerun without
   > --skills; unexpected local files are reported, never removed.

2. Treat existing artifacts as evidence, not as the future skill list. Inspect
   existing links, local overrides and policy blocks for ownership and
   conflicts before changing anything. A partial historical selection does not
   define what the consumer should install next; the destination revision's
   distribution frontmatter does.
3. Run the normal reviewed update or setup from the consumer root:

   ```bash
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory <enabled|declined> --check
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory <enabled|declined> [--codex-agents]
   ```

   Record the Basic Memory choice explicitly. A decline installs no memory
   skills, discovery pointers, routing or memory-specific managed guidance. An
   unknown choice installs the issue-only toolkit and says so; helpers never
   enable memory silently. When memory should be enabled on an existing
   consumer, pass `--memory enabled` and then use the `setup-basic-memory`
   skill as in the "Adopt and configure" section below.
4. Report unexpected local files and customized assets instead of removing
   them. Missing memory routing alone never authorizes removing an existing
   memory installation or deleting its configuration, and it never establishes
   a decline.

## Before adopting this revision

In each consumer/client, inspect all active hook sources. Remove only registrations
that call this library's `memory_lifecycle.py` marker or capture handler, preserving
unrelated handlers. Common project sources are `.codex/hooks.json`, inline
`.codex/config.toml`, and Claude settings; inspect active user-level sources too.
`update plan` can detect project sources, but cannot prove global hooks are absent.
Do not remove or change unrelated client trust. Retire the hook before changing the
library pin so the client does not invoke a removed script between steps.

Retain existing `.agents/memory-pending/` and `.workflow-memory-evidence/` while
reviewing unresolved captures. Do not reset write intent or blindly resend a note
whose old write outcome is uncertain. Inspect exact existing remote notes within
authorization; unresolved cases require reconciliation. The new library cannot
replay old receipts. If an old read-only inspection is needed, use the old pinned
revision in a separate checkout, without re-enabling automatic writes.

## Adopt and configure

1. Adopt a reviewed library commit after preserving submodule edits. Inspect the
   consumer's `.agents/skills/workflow-memory` link and remove it only if it points
   to the retired shared skill under `.agent-workflows/.agents/skills/workflow-memory`.
   Preserve a regular file/directory or a link to another local implementation for
   separate review. The installer flags a leftover shared link as a stale library
   link instead of leaving it broken.
2. Remove old prose requiring a Stop hook, evidence wrapper or
   `workflow-memory-milestone`. Preserve other rules. `update plan` notes such
   prose and a `memory_lifecycle.py` capture hook but never edits them. Do not
   remove the previous generated memory pointer block — the marked
   `## Development memory` block that tells the agent to read
   `.agents/memory/config.md` — by hand: the `setup-basic-memory` skill
   replaces it under review. A customized marked block needs a reviewed
   migration: preserve owner intent and adjust it explicitly with the skill.
3. Carry over the intended project and read scopes from the old routing; choose
   the existing client-native MCP connection. No `backend` or `file_root`.
4. Link the skill and review the routing from the consumer root:

   ```bash
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled
   node .agent-workflows/bin/agent-workflows.ts install --project . --memory enabled --check
   ```

   The installer links `setup-basic-memory`, retaining existing issue skills.
   The skill then guides the reviewed `AGENTS.md` edit; the installer never
   writes it. Basic Memory's own skills are
   [installed from upstream](upstream-skills.md). Nothing stages or commits.
   The scope rules are in [configuration](configuration.md).
5. Old v1 `.agents/memory.toml` and `.agents/memory.local.toml` are no longer read.
   Review any tracked copies before retiring them; keep unrelated config intact.
6. Check the recorded T3 choice. `.agent-workflows-t3.json` carries
   `"memory": {}`; leave no `memory.routing_source`, which this version ignores
   (see [the T3 worktree setup guide](../t3-checkout-readiness.md)).
7. Verify native project-scoped search/read in a fresh client session. If authorized,
   verify a uniquely owned capture and exact read-back, then retrieve the same note
   from another client. Delete only disposable test material. Installed files alone
   do not establish skill discovery or cross-client access.

The same setup applies on Linux and Mac. Connection names can differ locally as
long as they map to the same Basic Memory service and project. No NAS mounts,
custom hook commands, evidence hashes or milestone fences are required.

## Choose or change the connection name

`basic_memory` is the recommended connection name in current setup examples and
instructions, independent of where the service is hosted. The name is the
owner's choice and is not part of routing: the `AGENTS.md` block holds no server
name. Existing names such as `basic_memory_nas` — or any custom name — remain
valid, nothing renames automatically, and a working connection needs no change.
A rename changes only the local name mapping; the service, its data and its
authentication are untouched. It needs owner authorization for that client,
machine and scope, and the order below matters: the connection name and the tool
permission prefix derived from it must stay aligned, so a partial rename can
break access.

Every harness has the same pieces:

- **Connection entry:** a name mapped to an endpoint or launch command plus
  authentication, possibly in several scopes or layers with a precedence order.
- **Tool permission rules:** keyed by the server name or a tool prefix derived
  from it, for example Claude Code's `mcp__<server>__*`.
- **Reload:** the client must load the changed configuration before a session
  can discover the renamed tools.

In order, per client and machine:

1. Inspect the effective configuration offline using the output allowlist in the
   [client connection reference](../../.agents/skills/setup-basic-memory/references/client-connection.md);
   record the winning entry's scope, endpoint and authentication references.
2. Add the new entry alongside the old one in the same scope, copying the
   endpoint or launch command and the authentication references exactly. In T3
   this goes through the [`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md)
   flow. Adding an entry is an owner-authorized client-configuration change.
3. Update the client's tool permission rules for the new name or prefix; keep
   the old rules until step 5.
4. Reload the client as its guide describes and start a fresh session. Verify
   tool discovery under the new name, a scoped search and read with the
   configured project, and — only where writes are authorized — a disposable
   write with read-back. Record the client, version, machine, scope and actual
   outcome.
5. Remove the old entry and its permission rules only after every consumer
   that uses that client on that machine works under the new name. Removing it
   earlier breaks consumers still using the old name.

Rollback reverses the order: re-add or restore the old entry and its
permission rules, reload and verify, then remove the new entry last.

Preserve throughout: project identities, read/write scopes, endpoints,
authentication references, custom instructions and unrelated settings.

Per-harness details live in the client guides:

| Harness | Entries, permissions and reload |
|---|---|
| Claude Code | [docs/claude.md](../claude.md): scopes and `claude mcp` commands under "Review the connection scope"; fresh-session reload under "Fresh-session read evidence" |
| Codex | [docs/codex.md](../codex.md): layered `config.toml` under "Inspect the effective configuration"; new-session reload under "Reload and verify" |
| OpenCode | [docs/opencode.md](../opencode.md): `mcp.servers` entries, precedence and `opencode reload` under "Register the connection" and "Reload and verify in T3 Code" |
| Devin | [docs/devin.md](../devin.md): T3 ACP exposure is one possible MCP source alongside Devin-owned and imported configuration, so report the connection as unknown when T3 has no registration; `devin mcp` manages CLI-side entries |
| Grok | [docs/grok.md](../grok.md): the probes found no Basic Memory tools; no working connection procedure was verified, and other configurations remain untested |

Verification records keep the names actually used: historical notes, stage
files and test outputs that mention `basic_memory_nas` or another name describe
what was observed and are not edited to the new name.

## Move a home-folder connection to project scope

Consumers that keep a user- or local-scope connection can move gradually to a
project-scope registration — one project at a time, never automatically. No
toolkit command moves, overwrites or deletes existing entries.

1. Register Basic Memory at project scope through the
   [`configure-mcp`](../../.agents/skills/configure-mcp/SKILL.md) flow (in T3,
   with `projectId`), or with the client's own CLI outside T3. If an existing
   entry would shadow the project entry, reconcile that entry first.
2. Verify a fresh-session scoped read per the client guide.
3. Remove the home-folder entry only when no remaining project needs it. A user
   who prefers the global connection simply keeps it; nothing changes for them.

## What remains

Project routing, useful development provenance, honest persistence reporting and
GitHub's role as task tracker remain. Capture and resume use upstream guidance.
Native recapture synthesizes the matched thread note instead of creating immutable
checkpoints. Historic shared notes and prior verification records remain readable.

No backups, schedules, tracker edits or remote note cleanup are performed by
this migration. Native MCP unavailability is reported in the handoff; there is no
custom queue/replay engine after migration.
