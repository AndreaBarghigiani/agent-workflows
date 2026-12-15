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
  "memory": {"routing_source": null}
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
preserved. `memory.routing_source` is a preparation input only: it names the
reviewed non-secret file copied into a fresh worktree when memory is enabled.
Match the derived reference-only expectations to the pinned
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

## Base, pins and local routing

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
only missing skill/profile links and memory routing. It verifies that links
resolve to this checkout's library, preserves regular profile overrides, and
refuses conflicting/customized assets. It does not rewrite the consumer's
`AGENTS.md`; missing or customized managed pointers require normal reviewed setup.

Memory-disabled consumers need neither memory files nor MCP access. For enabled
memory on the current routing model, the managed `AGENTS.md` vault-routing
block — committed and tracked — is itself the propagation: `memory.routing_source`
stays `null` and no file is copied at all. The tracked block already names the
write/read scopes the worktree receives, so preparation only verifies that
`AGENTS.md` is unignored, committed in `HEAD`, free of hidden-drift index
flags, and that the managed block in `HEAD` is byte-identical to the working
tree's (unrelated `AGENTS.md` edits are fine). `--check-routing-source` and
`--reconcile-routing-source` then report that no copying or reconciliation is
needed.

Consumers still on the legacy v2 layout keep their two reviewed propagation
models and an existing `.agents/memory/config.md` is preserved. In the default
model the memory directory is
ignored: `memory.routing_source` names a reviewed non-secret file relative to
the consumer root, available in a fresh checkout, and the helper restores the
ignored generated file from that tracked copy. This source contains routing
instructions, never credentials or client connection settings. The destination
must match its declared source if both exist.

In the shared-routing model the memory configuration is intentionally unignored
(`setup_memory --share-config` or a reviewed ignore edit) and
`.agents/memory/config.md` itself is tracked. Then `memory.routing_source` may
stay `null`: the generated file is already present in every fresh worktree.
That null form is valid only while the file is unignored, committed in `HEAD`,
clean in both the index and the working tree, and current. "Current" means the
byte-exact output of the current reviewed `.agents/memory/config.toml`; the
main checkout's `--check-routing-source` applies the same missing, stale and
customized generated-routing classifications as memory setup. A fresh worktree
can lack the reviewed input, so preparation cannot recompute the output there:
it verifies the tracked copy's Git state and treats the committed bytes as the
routing the worktree receives. Validate currency in the main checkout before
creating worktrees.

An ignored, untracked, merely staged, missing or dirty generated file fails the
null-source check even when some bytes are present; an ignore rule matching a
tracked file is still a failure because the propagation setup was not the
reviewed shared-routing state. The remedy is to restore/refresh routing in the
main checkout, make the generated file unignored, commit it cleanly, or instead
declare a reviewed non-secret `memory.routing_source` explicitly. The reconcile
command never declares or repairs a null source implicitly. Symlink sources,
destinations and parent paths are refused. Other memory artifacts and client
settings remain consumer-owned; declare and prepare those separately when needed.
A local routing check does not establish runtime MCP connectivity.

When the consumer opts into generated project-scope client connections
(`[connection]` in the reviewed routing — see
[connections](memory/connections.md)), the setup action also renders them in
each worktree: the generated `.agents/memory/config.md` carries the reviewed
client selection, so one library command regenerates the ignored connection
files from the machine-local profile. This is a legacy v2 mechanism — on the
tracked-routing model `[connection]` lives in the ignored, preserved
`config.toml`, which a fresh worktree does not receive; the dedicated
connection slice retires that table and is not covered here. The library
ships the command; the
consumer owns the action, so compose it after the readiness launcher — only
the first `runOnWorktreeCreate` action executes:

```
node .agent-workflows-t3.mjs && \
  node .agent-workflows/bin/agent-workflows.ts setup_memory_connections --project .
```

Without a recorded selection the command exits doing nothing. A failed run
names the missing prerequisite — the machine profile, an ignore entry, a
conflict or shadowing. Codex inherits the main checkout's path trust for a
linked worktree through the common Git directory; only an explicit
`[projects."<worktree>"]` trust level overrides that fallback.

The opt-in selection reaches a worktree only through tracked routing —
either the explicit tracked routing source or, in the shared-routing null
model, the tracked generated file itself — so after enabling or changing
`[connection]` reconcile and commit the explicit source or refresh and commit
the generated file, plus `.gitignore`, which carries the generated connection
ignore entries — **before** creating worktrees:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --reconcile-routing-source
```

A stale tracked source or tracked generated file restores routing that
predates the opt-in; the worktree command detects the leftover ignore entries
and fails with the routing repair route rather than silently reporting no
selection. In the default ignored-input model the `setup_memory.ts` repair
does not apply there because `config.toml` is git-ignored and absent in a
worktree.

The declared source is a tracked copy of the generated
`.agents/memory/config.md`; keep it byte-identical. With a null source the
generated file is the tracked copy, so `--reconcile-routing-source` does not
apply: refresh it with memory setup and commit it yourself, or declare an
explicit source first. When migrations retire or rename routing artifacts,
the recorded path drifts and every fresh worktree fails preparation. Check
and repair an explicit source explicitly:

```bash
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --check-routing-source
node .agent-workflows/bin/agent-workflows.ts t3_readiness --project . --reconcile-routing-source
```

Both commands require the library pin to match the committed consumer
gitlink. After a pin change, obtain owner authorization for its commit
before checking or repairing; a pin-state refusal leaves this verification
pending and is not a routing-drift verdict.


The check is read-only. With `memory.routing_source: null` and a managed
vault-routing block in `AGENTS.md`, it reports that the routing is tracked in
`AGENTS.md` and no reconciliation applies — after the same committed-block
verification preparation performs. If the block is tracked but the recorded
source still names a file, preparation explains the mixed state and asks the
owner to re-record the enabled choice with `memory.routing_source: null`
rather than copy a legacy file. For an explicit source it reports a missing or
mismatched recorded source — or a recorded path that cannot hold the tracked
copy — with the exact repair command. For a null source it reports the
generated file's ignore/tracking/cleanliness problem and still applies the
`setup_memory.ts` remedy when that generated routing is absent, stale or
customized. The explicit-source repair writes the named file with the exact bytes of
the current generated routing and repoints `memory.routing_source` to
`.agents/memory-routing.md` only when the recorded path cannot hold the
tracked copy: the generated destination, the reviewed `config.toml` input,
and retired v1 names `.agents/memory.toml`/`.agents/memory.local.toml` always
move, as does any git-ignored path — including `.agents/memory/` unless that
directory is shared and tracked. It preserves a conflicting relocation target, leaves any
retired source file untouched for reviewed retirement, refuses missing,
stale or customized generated routing, and never declares a `null` source —
those stay `setup_memory.ts` and reviewed-setup territory. Reconciliation
runs only on explicit invocation, is idempotent on rerun, re-runs readiness
verification, and reports what changed; review the diff and commit it
yourself. Migrations that retire routing artifacts run the same check before
completing; see [the memory migration guide](memory/migration.md).

## Recreate an Antigravity MCP registration

Install and update planning report when a project declares MCP services and
`.agents/mcp_config.json` is absent. To have the creation-time action restore
selected Antigravity registrations, review a redacted `mcp_configure plan`
with Antigravity as the only destination. Include the source client in
`--clients` when the plan reads a source registration. Then explicitly
approve and track the selection in
`.agents/antigravity-mcp.json` alongside the MCP requirements manifest. Review
changes to the selection or its source connection before using them in new
worktrees. The selection contains service IDs and registration names only.

```json
{
  "version": 1,
  "services": {
    "basic-memory": {
      "registration": "basic_memory_nas",
      "source": {"client": "claude", "registration": "basic_memory_nas"}
    }
  }
}
```

Use the service ID declared in `.agents/mcp-requirements.json`. Omit `source`
for a service with a portable no-auth URL in its manifest declaration. A
service with a `local_config_ref` can use an explicitly selected project
registration in Claude's `.mcp.json` or OpenCode's `opencode.json`. The source
must be an enabled, plain Streamable HTTP registration with a reviewed,
credential-free endpoint. For OpenCode the registration must explicitly
set `"oauth": false`, as the Basic Memory renderer does. OAuth, bearer or
API-key auth, credential references, stdio, and source headers require
separate manual configuration. Never put credentials in the endpoint or
in the selection.

Append the command to the **existing synchronous creation-time action**.
For a project that restores Basic Memory connections, run it after those
connections are rendered:

```bash
node .agent-workflows-t3.mjs && \
  node .agent-workflows/bin/agent-workflows.ts setup_memory_connections --project . && \
  node .agent-workflows/bin/agent-workflows.ts setup_antigravity_mcp --project .
```

Use the project's pinned library path. Update the effective action in T3
project settings and keep the tracked action candidate in sync if you use
one. Keep the generated `.agents/mcp_config.json` ignored if the intended
behavior is to recreate it per checkout. The helper creates the complete
file only when absent. A matching existing configuration is reused
byte-for-byte, including unrelated settings. An existing file missing a
selected registration, a conflicting registration or an unsupported
connection fails setup and preserves the file. Use an explicitly confirmed
`mcp_configure` plan for additions or changes to an existing file. Without
the selection file, the setup command exits successfully without writing.

Run `setup_antigravity_mcp --project . --check` through the dispatcher for a
read-only check after preparing any selected source. It reports when the
file would need creation or the selection cannot be satisfied. Verify actual
tool availability separately in a fresh Antigravity session. For Basic
Memory, use a bounded read scoped to the project's configured routing.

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
routing/actions for a reviewed decision. Missing-source and routing-conflict
readiness failures name `memory.routing_source` in `.agent-workflows-t3.json`
and cite the reconcile repair for an explicit source, the tracking remedy for
a null source, or `setup_memory.ts` when the generated routing itself is
absent or stale. `install.ts` and `setup_memory.ts`
check failures identify the specific missing, stale, customized or conflicting
artifact and print either a deterministic repair command or the reviewed input
required. Existing consumers use this procedure
independently of `update-agent-workflows`. No rollout to other consumers or
remote memory write is implied.
