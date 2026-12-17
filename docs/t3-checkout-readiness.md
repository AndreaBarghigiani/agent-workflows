# T3 Code worktree setup

This optional integration prepares the consumer's declared checkout inputs before
a T3 agent starts. It does not own worktree creation, relocation, removal or
cleanup. New and existing installations use the same procedure; enabling it does
not update the library pin or change the derived toolkit installation.

Ask: “Enable T3 Code worktree setup for this project.” The agent follows this
guide using the existing pinned library and its derived toolkit. Internal filenames,
command flags and the generated action identifier retain their readiness names.

## Choose once, then preserve the selection

During initial setup, ask whether to configure T3 only when neither the session
nor existing configuration establishes the choice. Ordinary installation finishes
when declined, with no T3 connectivity or memory prerequisite. Record the choice:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --record-choice declined
```

For enablement, first inspect the existing installation and review a JSON file
with its actual library path, base and profile selections. Do not infer a missing memory
file as a decline. The expected skill set is derived from the pinned library's
distribution frontmatter together with the consumer's recorded Basic Memory
choice, so no skills are listed here. For example, replace these
consumer-specific values:

```json
{
  "choice": "enabled",
  "library": ".agent-workflows",
  "base": "origin/integration",
  "profiles": ["issue-implementer.toml", "issue-reviewer.toml"],
  "memory": {}
}
```

Older configuration files that carry an explicit `skills` array are accepted
and ignored; the derived toolkit replaces that selection. The same applies to a
legacy `memory.enabled` boolean: the Basic Memory capability choice lives only
in `.agent-workflows-capabilities.json`, which must exist before T3
preparation — an unknown choice cannot derive the expected toolkit. A legacy
flag that disagrees with the recorded choice is refused. Omit local skill
overrides from consideration; the derived toolkit reports them instead of
overwriting them. Existing regular profile overrides are permitted and
preserved. Use an empty `memory` object. `--check` reports a leftover
`memory.routing_source` so you can remove it and refresh the root launcher
(see [the memory migration guide](memory/migration.md)). Match the derived
reference-only expectations to the pinned
skill's frontmatter and the exact installer-owned pointer in `AGENTS.md`.
The `library` path is relative to this checkout, supports nondefault locations,
and must identify its committed submodule gitlink. The index and initialized
library must agree with that pin. Make prerequisite pin changes through a
separately reviewed normal update, never by bypassing this check.

From the consumer root, using its initialized pinned library:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . \
  --record-choice enabled --config-file reviewed-t3-inputs.json
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --configure-action
```

Use the actual declared library path in these setup commands. The helper records
`.agent-workflows-t3.json` and generates `.agent-workflows-t3.mjs` plus a safely
merged root `t3.json` import candidate. Track these three non-secret files and
`AGENTS.md` so a fresh checkout receives them. Review the diff before committing;
setup never stages or commits. Unchanged reruns preserve choices and generated
bytes. A declined consumer can explicitly enable later using the reviewed input
file and `--replace-choice` with `--record-choice enabled`. Other changed choices
also require this explicit flag; no selection or pin is changed implicitly.

The generator preflights existing files, actions and prerequisites. It preserves
unrelated `t3.json` fields/actions, refuses customized or stale launchers and
conflicting action identities, and stops for an existing creation-time action.
It cannot observe GUI-only actions: inspect those immediately before importing,
compare with your baseline, and stop if they changed. Preserve setup behavior by
reviewing a command composition or an explicit role replacement. Do not mark
multiple actions as setup and assume they all execute. A customized composition
needs its own reviewed verification; the helper intentionally refuses to overwrite
it. Generated assets changing after a library update require an explicit reviewed
refresh, not deletion to bypass conflict protection.

## Base, pins and memory routing

`base` is an available local ref, remote-tracking ref or commit that must be an
ancestor of checkout `HEAD`. Choose the integration base used for that task,
including the parent branch for a stack. Local refs use local commits;
remote-tracking refs reflect the last fetch and are not refreshed by readiness.
The harness's **start from origin** choice may fetch separately. An ancestor
check cannot prove which branch the harness originally selected when multiple
branches share that ancestor; review the harness workspace choice too. When a
stack's parent advances beyond this checkout, update/rebase through the normal
reviewed workflow rather than reset to satisfy readiness.

The root launcher checks base ancestry and the committed/index library gitlink
before initializing only that missing library submodule. It refuses nonempty
unexpected directories, symlink paths, modified `.gitmodules`, initialized wrong
pins and dirty libraries. It does not fetch a base, update a library pin or reset
an existing submodule. Git's existing transport/authentication policy applies;
failed initialization is an actionable prerequisite error, not permission to
change authentication. Other uninitialized/mismatched pinned submodules are
reported for explicit preparation; they are not repaired implicitly.

The launcher then invokes `scripts/t3_readiness.ts --prepare` from this checkout's
pinned library. The helper preflights the full derived toolkit before restoring
only missing skill/profile links. It copies no memory routing: the routing
travels in the tracked `AGENTS.md`, which every fresh worktree already has. It
verifies that links resolve to this checkout's library, preserves regular
profile overrides, and refuses conflicting/customized assets. It does not
rewrite the consumer's `AGENTS.md`; missing or customized managed blocks
require normal reviewed setup.

Memory-disabled consumers need neither a memory block nor MCP access. For
enabled memory, the managed block in the tracked `AGENTS.md` holds the routing
(a reviewed edit guided by the `setup-basic-memory` skill), so a fresh worktree needs no routing
source, no ignored file and no extra setup command. Commit the `AGENTS.md`
block before creating worktrees. `--check` and `--prepare` restore only skill
and profile links; the routing is never copied. A local routing check does not
establish runtime MCP connectivity.

An older manifest or `t3.json` that still names the removed pieces needs a
cleanup: drop `memory.routing_source` from `.agent-workflows-t3.json`, and
remove `setup_memory_connections` and `setup_memory` from the worktree setup
command, which fails with an unknown command otherwise. `update plan` notes the
command when it still finds it. The `t3_readiness` routing-source check and reconcile flags no longer
exist.

## MCP registrations

T3 Code owns MCP registration and authentication, so the creation-time action
no longer recreates Antigravity registrations for new worktrees. Declare the
project's services and register them in T3 with the
[`configure-mcp`](../.agents/skills/configure-mcp/SKILL.md) skill, Basic Memory
included. The creation-time action writes no client file, and no toolkit
command parses or writes client configuration.

## Import and verify separately

Issue #34 qualified the fallback in
[T3 setup actions and effective settings](t3-code-setup-actions.md): on T3 0.1.1,
`project.scripts` metadata updates read back but did not execute setup. Effective
project settings can override that metadata. Generating `t3.json` alone does not
register an action. Do not use private persistence or claim unattended registration.

In T3 Code 0.1.2, open the target project's settings, **Actions**, **Import
scripts**, then **Import from t3.json** and **Agent workflows checkout readiness**.
After import, inspect the effective action list and its settings. The generated
action has `runOnWorktreeCreate: true`, `async: false`, `runOnSettle: false` and no
preview URL requirement. GUI labels and permission scopes can differ by version;
#34 documents override resolution and the distinct GUI/MCP write permissions.

The generated action's `id` must satisfy T3's script-ID rule: 1-24 lowercase
letters, digits or hyphens, starting with a letter or digit. Earlier generated
files carried the retired 34-character `agent-workflows-checkout-readiness` id,
which T3 rejects on project updates. When a pin bump changes the identifier, run
`--configure-action` to rewrite the `id` in place — a composed command and
unrelated entries are preserved — commit the regenerated `t3.json`, then
import the action as above unless the project already registered it: T3
offers a `t3.json` entry only when no registered action shares its name or
command, and a registered action keeps working with the new pin. T3 assigns
GUI-imported and hand-created actions their own ID derived from the action
name, so the effective action's ID can differ from the `id` in `t3.json`;
that is expected, not drift.

### Offline registration evidence

`t3_readiness --check` deliberately separates local readiness from T3
registration. Without evidence it exits 0 when the local prerequisites pass,
prints `Local readiness: ready`, then a prominent
`WARNING: T3 action registration: unverified` with the next step. That warning
is not a registration pass. Registration verification is offline: the helper
never calls T3 and never reads T3's private storage. Capture the project's
effective action list with T3 tools, save it as a JSON file outside the
checkout, pass that file, and delete it afterwards because captured commands
can be private:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . \
  --check --registration-evidence "${TMPDIR:-/tmp}/captured-t3-actions.json"
```

The evidence shape is exactly a top-level JSON array of action objects. Every
object must carry nonempty string `name` and `command` fields. Other captured
fields are allowed; `runOnWorktreeCreate` is used for the creation-order
warning described below, while unrelated fields are ignored. The evidence must
be a regular file of at most 1 MiB (a symlink to a regular file is accepted).
The file can contain unrelated project actions. For example:

```json
[
  {
    "id": "agent-workflows-checkout",
    "name": "Agent workflows checkout readiness",
    "command": "node .agent-workflows-t3.mjs",
    "runOnWorktreeCreate": true,
    "async": false
  }
]
```

Matching never uses `id`, because GUI import derives its own ID. Leading and
trailing whitespace is ignored. A command match means the captured command is
the expected effective command, or it runs the current launcher either directly
(`node .agent-workflows-t3.mjs` or `node ./.agent-workflows-t3.mjs`) or as the
first step of a `&&` composition. A current command match proves the effective
registration even when the captured name differs. When the name also matches
case-insensitively, the report says it matched by name and command.

A case-insensitive name match with a non-retired command that is not recognized
as running the readiness launcher is still reported as registered by name and
exits 0, but with a warning that the captured command needs review; the helper
never prints that command. The managed name on the retired Python launcher is
stale. Because T3 hides an import candidate whose name already exists, the
remedy is to edit the existing action's command in T3 project settings, or to
remove that action and then import. A retired launcher command with no matching
name is stale too, while evidence with neither a matching name nor a matching
command is missing; those cases fail as `T3 action registration: missing` and
name the import step (**Actions → Import scripts → Import from t3.json**).

If the tracked `t3.json` action, or a captured matching action or first
worktree-creation action, still invokes a retired `setup_memory_connections`,
`setup_memory` or `setup_antigravity_mcp` dispatcher command, `--check` fails
as stale and names the command. The tracked check runs with or without
registration evidence and reports `T3 worktree action: stale`; a captured
action reports `T3 action registration: stale`. Remove that step from the
tracked `t3.json` command and from the registered action in T3 project
settings, then recapture the evidence. See
[the memory migration guide](memory/migration.md).
When the captured entries include `runOnWorktreeCreate`, T3 runs only the first
action with that field set to true. If the matched readiness action is not that
first action, registration stays `registered` but the report warns that new
worktrees will not run it. When no captured entry carries the field, the report
says nothing about creation order.

Malformed or excessively deep JSON, an unreadable or non-regular file, a file
over the size limit, a non-array document or an entry missing a nonempty string
`name`/`command` is an input error beginning `Invalid registration evidence:`.
It is never evidence of either registration or absence.
`--registration-evidence` is valid only with `--check`.

Before claiming delivery, verify these separate milestones on an authorized
disposable/pilot project:

1. Assets generated and local validation passed.
2. Action imported and present in the effective project settings.
3. Setup executed synchronously before the fresh agent began.
4. Selected skills were discovered in the fresh session.
5. Runtime MCP connectivity verified, unverified, or not applicable.

For read-only local checks, after configuration and preparation:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --check
node .agent-workflows-t3.mjs --check
```

The helper checks all declared prerequisites and generated definitions, then
reports the registration verdict described above; the standalone launcher's
`--check` checks only its bootstrap/base/pin prerequisites. Neither initializes,
restores, rewrites, registers or executes setup. For an explicit local
preparation run, invoke `node .agent-workflows-t3.mjs`.

Troubleshoot the exact failure: review a wrong base, unavailable pin or transport;
restore a missing managed pointer through normal setup; preserve customized
routing/actions for a reviewed decision. `install.ts`
check failures identify the specific missing, stale, customized or conflicting
artifact and print either a deterministic repair command or the reviewed input
required. Existing consumers use this procedure
independently of `update-agent-workflows`. No rollout to other consumers or
remote memory write is implied.
