# Update procedure

Use the consumer's active checkout as the project boundary. Read its root
`AGENTS.md`, applicable path rules, engineering/check documentation, and the
current and destination library instructions. If configured, retrieve relevant
Basic Memory context using the consumer's existing route. A consumer with no
managed `AGENTS.md` vault-routing block and no `.agents/memory/config.md`
means routing is unavailable: disclose that and
continue from repository evidence without inventing routing or writing memory.

## Plan before changing

From the consumer root, look at `git status --short --branch`, recent commits
and the parent diff, then run the plan on the pinned dispatcher:

```bash
node .agent-workflows/bin/agent-workflows.ts update plan --json
node .agent-workflows/bin/agent-workflows.ts update plan --target <sha> --json
```

Without `--target` the plan runs no fetch of its own. With `--target`, a
full commit SHA already in the library is used as is; a branch, a tag or
any other SHA is fetched from the consumer's recorded submodule URL
(`submodule.<name>.url`, else an absolute `.gitmodules` URL; a relative one
needs `git submodule init` first), so `main` means the remote's current
branch. The fetch writes no refs, does not prompt in the terminal, and
fails as a `target-unavailable` stop; a note names the URL it fetched
from. A partial clone may also download missing objects from its own
remote while the plan reads it, as any Git command does. Without `--json` it prints the same plan as text. It
reports:

- `library` and `pins`: the library path, the index and committed gitlinks,
  HEAD, any attached branch, dirty state, and whether the pin is current,
  staged for adoption, ahead or diverged. Dirty state comes from
  `git status` in the library, which runs any filter drivers you
  configured (such as Git LFS), as your own `git status` does.
- `stops`: states that are refusals rather than a refresh — a missing or
  uninitialized pin, a dirty, ahead or diverged library, an unavailable or
  mismatched target, nested submodules in the library, existing links or files the installer would refuse,
  unreadable recorded choices, or memory routing the helper cannot
  refresh. The command exits 3. Report each reason to the
  owner; do not reset, clean, stash or force past it.
- `install`: the exact `install` and `install --check` commands with the
  flags that apply to this checkout, and the reason for each decision.
- `follow_ups`: the `setup_memory` and `t3_readiness`
  commands that apply, in order, and when each runs.
- `git`: advisory findings from local Git state: the branch is behind its
  upstream, or the old and new pins have separate histories. They never become
  stops and never change the exit code.
- `mcp`: advisory findings about this machine's MCP registrations, defined in
  [MCP discovery](../../../../docs/mcp-discovery.md#update-plan-advisory).
  They never become stops and never change the exit code.
- `owner_questions`: choices only the owner makes, such as the
  delivery-profiles offer or selecting Claude. Ask them; add the flag the
  plan names only on an explicit yes. Each question carries what the yes
  would change or what would refuse it, such as the `@AGENTS.md` import a
  Claude selection adds to `CLAUDE.md`; a refusal must be resolved before
  the flag is added. Selecting Claude adds
  `--claude-skills` to both `install` commands and, for a memory-enabled
  consumer, to both `setup_memory` commands. On a legacy v2 consumer, when
  `.gitignore` lacks the
  memory directory entry and nothing there is tracked, the plan asks
  whether the consumer intentionally shares the directory; only on that
  answer add `--share-config` to both `setup_memory` commands, otherwise
  the helper adds the ignore entry. The tracked `AGENTS.md` routing adds no
  ignore entry and asks no share question. Existing ignore rules are never
  removed.
- `notes`: facts to carry into the handoff.

Present the Git findings to the owner with the plan review, even when there
are none, and include the notes about what could not be checked. The plan
compares local refs that may be old. If the branch is behind, let the owner
decide whether to update it first; don't fetch or switch branches for them.
Separate histories are not a downgrade, even when the version number is lower;
the library's `CHANGELOG.md` explains the new numbering.

Present the MCP findings to the owner with the plan review: both counts, the
manifest notice, unreadable files, and each harness with its reason. Say that
only this machine was inspected, and report zero findings as a result rather
than leaving the section out. Don't repair anything during the update;
`configure-mcp` and the memory-connection workflow need their own
authorization. If the pinned dispatcher is v0.4.0 or older, its plan has no
`mcp` key: say so, and present the findings from the post-adoption rerun.

A missing memory choice or configuration is an initial-setup or enablement
route, not evidence that a pin update failed. Parent dirt alone does not
authorize discarding anything; leave it intact and plan only the isolated
pin/install edits.

## Identify and adopt the target

Use the exact reviewed commit, an explicitly requested tagged version resolved
to its SHA, or an explicitly requested latest `main`, and pass it to the
plan as `--target`. Fetching the target does not authorize adopting it.
Confirm the fetch URL the plan names is the reviewed library, and stop for
the owner if it is not. Record the old and new SHA from `pins`; a moving
branch name is not a stable record.

If the old pin predates `update plan` or this skill, read the destination copy
first with
`git -C <library-path> show <target-sha>:.agents/skills/update-agent-workflows/SKILL.md`
and its referenced procedure, and inspect the checkout state by hand against
the same refusals. Keep the old SHA available to compare old managed
templates with `git show <old-sha>:<managed-template-path>`.

When the plan is ready and the owner accepted the target, adopt it in
detached mode, which is the pin adoption itself and not a conflict
workaround, then stage the gitlink so the installer's pin verification
passes:

```bash
git -C <library-path> checkout --no-overwrite-ignore --detach <target-sha>
git add <library-path>
```

Accepting the exact target and planned changes approves the refresh and —
unless the owner asks for a local-only result — the scoped update commit; see
[commit and land](#commit-and-land). Inspect the target's `README`,
migration notes, helpers and affected templates before executing them.
Compare the old managed templates with the consumer's installed blocks and
the destination templates; identify stale generated content separately from
genuine local edits and present exact proposed edits when policy text drifted.

## Refresh

Run the plan again from the adopted dispatcher; the destination's rules now
decide the flags. A target that predates `update plan` has no plan to rerun:
follow that target's own `update-agent-workflows` procedure instead. The plan
lists instruction edits the install will make, such as the `@AGENTS.md`
import it adds to an existing root `CLAUDE.md` when `--claude-skills`
applies; show them to the owner with the rest. Once the owner accepts it, run its `install` command, then
its `install --check` command, then each follow-up in order. Never pass
`--skills` or `--portable`. The plan never passes `--memory`: a reviewed
enablement or decline transition that is part of the update is the owner's
choice, recorded explicitly with `--memory enabled` or `--memory declined`
on the `install` command (the helper refuses to overwrite a different
recorded choice); then run the plan again, since the memory follow-ups
depend on the recorded choice. Otherwise leave
`.agent-workflows-capabilities.json` untouched.

The mutating install write also sets the clone-local
`submodule.recurse=true`; `update plan` does not write it and does not stop
when it is unset. The update does not stage the setting or touch
`.gitmodules`. In Git 2.56 it makes pull, checkout, switch, reset, restore,
fetch, grep, push and read-tree recurse into initialized submodules; push
defaults to `--recurse-submodules=on-demand` when `push.recurseSubmodules`
is unset. It neither initializes nor moves a submodule checkout.

Read the installer's output rather than predicting it. A refusal or a
`--check` failure names the artifact, link or block and prints either a
deterministic repair command or the reviewed input required; it is a failure
to report and resolve, not permission to remove protection. `retired:` lines
name proven removals; `preserved:` diagnostics name same-name entries to
review with the owner. A pin update alone does not remove policy already
embedded in the consumer's `AGENTS.md`.

Follow-up results that still need the owner:

- `t3_readiness --check-routing-source` runs after the update's scoped
  commit (the plan's `after the owner commits the pin`) — but only on a
  legacy v2 consumer that recorded a routing source. A consumer with the
  tracked `AGENTS.md` block and `routing_source: null` has no source check:
  the plan omits the command and T3 readiness verifies the committed block
  instead. A stale non-null record is named as a note. A pin-state refusal
  is not a routing verdict: on a local-only update report the check as
  pending and the update as unverified.
  Its printed repair (`--reconcile-routing-source`) runs only with owner
  approval and a reviewed diff.
- For every T3-enabled consumer the plan lists a registration follow-up after
  the pin commit. Capture the project's effective T3 action list with T3 tools
  as `"${TMPDIR:-/tmp}/captured-t3-actions.json"` outside the checkout in the
  documented top-level JSON array shape (each object needs nonempty string
  `name` and `command` fields), then run the planned
  `t3_readiness --check --registration-evidence
  "${TMPDIR:-/tmp}/captured-t3-actions.json"` and delete the evidence file
  afterwards.
  A missing action fails and names the GUI import step; import it in T3 project
  settings (**Actions → Import scripts → Import from t3.json**) and capture the
  effective list again. For a stale same-name action, edit the existing
  action's command instead, or remove it before importing, because T3 hides an
  import candidate whose name already exists. IDs are irrelevant because T3 can
  derive its own. Without evidence `--check` only reports registration as
  `unverified`; never report registration as confirmed from that warning.
  Registration evidence still does not prove that setup executed in a fresh
  worktree.
- The TypeScript-cutover `t3_readiness` commands refuse a pin that is only
  staged, so they run after the update's scoped commit. The first `--check`
  is expected to fail with either the migration diagnostic naming the stale
  launcher or a generated-asset diagnostic directing `--configure-action`;
  continue to `--configure-action` only on one of those and report any
  other failure. Until the regenerated
  action (`t3.json` and `.agent-workflows-t3.mjs`) is committed as well,
  fresh worktrees do not bootstrap; report it as pending on a local-only
  update. The stale `.agent-workflows-t3.py` is the owner's to remove.
- When the reviewed routing opts into generated client connections
  (`[connection]`, see `docs/memory/connections.md`), `setup_memory` also
  renders the ignored connection files for the selected clients
  (`.mcp.json`, `.codex/config.toml`, `opencode.json`) and their ownership
  record, and requires the machine-local profile
  (`~/.config/agent-workflows/memory-connection.toml`) to exist and stay
  valid. On a consumer whose vault routing moved to tracked `AGENTS.md`, the
  table lives in the preserved `config.toml` and behaves the same until the
  connection slice retires it. Show the owner those files among the planned
  edits. A missing
  profile is the owner's to provide. A profile change regenerates only
  helper-recorded entries, and an update neither adds nor removes
  `[connection]`.
- A recorded Claude auto-memory opt-out (`[claude] auto_memory = "off"` in
  the reviewed routing) replays through the same `setup_memory` follow-up
  without a flag when the Claude adapter applies: it merges
  `autoMemoryEnabled: false` into the untracked
  `.claude/settings.local.json`, and the plan's note names it. On a
  tracked-routing consumer with no `config.toml`, the same merge happens
  when `--claude-auto-memory off` is passed, and `.claude/settings.json` is
  the tracked alternative. The helper
  refuses a tracked file, invalid JSON, or an explicit
  `autoMemoryEnabled: true` — a memory-review stop, not something to edit
  around. The update never adds or removes the opt-in; the owner opts in
  with `setup_memory --claude-skills --claude-auto-memory off` and opts out
  by removing the table on legacy v2 or the record on tracked. See
  `docs/claude.md` for precedence and overrides.
- `setup_memory --check` findings (connection drift, missing ignore entries,
  shadowed entries, missing Codex trust or Claude approval, routing-source
  drift) are for owner reconciliation, not silent repair. The update never
  creates, edits or reads credential values, and no live MCP probe is part
  of these commands.
- `memory_preflight` reads local files only and checks Basic Memory
  server-release / `skills-lock.json` compatibility. It runs during
  `setup-basic-memory` or when installing or upgrading Basic Memory's
  server or upstream skills, using the
  [recorded release](../../../../docs/memory/configuration.md#recording-the-server-release)
  or an owner-confirmed `--server-release`, never guessed or read from
  the MCP handshake. During a routine pin refresh, the `memory_preflight`
  compatibility notice is strictly advisory: it never blocks adopting or
  landing the update when `[server]` is absent or `skills-lock.json` is
  unverified (an invalid or incomplete `[server]` table in `config.toml`
  still stops routing validation). For a
  memory-enabled consumer crossing library version 0.2.1 or changing
  Basic Memory's server or upstream skills, follow
  `docs/memory/consumer-update.md` in the library and record the previous
  pin, the installation flags, any server-release record, and the instruction
  state before changing anything; that record is what a rollback needs.
- An update past library version 0.2.1 retires the four Basic Memory skills
  the library used to vendor. Tell the owner the project has no memory skills
  until the upstream ones are installed at the release matching its server
  (`docs/memory/upstream-skills.md`); running that installer is the owner's
  decision.
- Consumer-owned integration references stay valid after the retirement of
  `add-integration` and `use-integration` — see `docs/integrations.md`.

## Commit and land

After the install refresh and the plan's after-refresh follow-ups, approving
the exact target SHA and the planned changes authorizes the scoped
update commit: the library gitlink plus every tracked path the refresh
changed — installer-managed `AGENTS.md` blocks, a tracked routing source,
generated T3 assets and the like. Create it on the branch the consumer's
rules select for the update — its integration branch where routine pin bumps
land directly, a topic branch where a pull request is required. An explicit
local-only request stops before this commit: run the refresh and the checks
that do not require a committed pin, leave the staged adoption and working
changes for inspection, and report the update as local-only with
committed-pin verification pending.

Keep the commit scoped. Stage nothing beyond the update's own paths and
commit just them:

```bash
git add <library-path> <tracked refresh paths>
git commit --only -m "chore: bump agent-workflows to vX.Y.Z (oldsha..newsha)" -- <same paths>
```

`--only` commits the named paths' current state — the adopted gitlink, staged
new files and worktree edits — while unrelated staged work stays staged and
unrelated unstaged work stays untouched. If unrelated changes share a path
the update must commit, the update cannot be isolated: stop, name the
blocking paths and leave everything staged and unstaged for the owner.

The plan's committed-pin follow-ups run after this commit — the
TypeScript-cutover `t3_readiness` commands, registration evidence check and
`--check-routing-source` refuse a pin that is only staged.
Their approved outputs, such as the
regenerated `t3.json` and `.agent-workflows-t3.mjs` or a reconciled routing
source, are tracked follow-up changes: commit them the same scoped way
before landing. Then execute the consumer's required checks; a failed
required check — consumer lint or format validation, a helper `--check`, or
a committed-pin check — blocks landing. Keep the local commit and the
remaining diff for diagnosis and report the failure; do not roll back
unrelated work or claim success.

Land through the consumer's authorized path: push directly only where its
rules permit it and the owner authorized the push; open a pull request where
they require one. Carry the update through the authorized steps and report
any remaining check or approval — a PR awaiting review is reported as open,
not landed. After a direct push or an authorized merge, verify the remote
target branch records the intended gitlink:

```bash
git fetch <remote> <target-branch>
git ls-tree FETCH_HEAD -- <library-path>
```

Report the update as landed only when that listing shows the new pin SHA.

A local `git merge` doesn't move the submodule, even with
`submodule.recurse=true`. After merging, run:

```bash
git submodule update -- <library-path>
git submodule status -- <library-path>
```

The status line must show the new pin SHA without a leading `+`, `-` or `U`.
Otherwise the consumer's checks run against the old library.

## Verify and hand off

After the refresh, inspect parent and submodule status/diffs and confirm the
recorded old/new SHAs, intended gitlink, derived toolkit links, reference-only
pointer and policy blocks. When tags resolve for either pin, report its version
name alongside its SHA; report the SHA alone when no tag resolves. Consumer pin
bump commits use this convention:

```text
chore: bump agent-workflows to vX.Y.Z (oldsha..newsha)
```

Replace `vX.Y.Z` with the destination version and the SHA placeholders with the
old and new pins.
Execute the consumer's required lint, read-only format, focused and mandatory
checks with their documented context and scope. Report exact commands, exit
status, revision and scope. Distinguish an unconfigured tool from a configured
check that was not run. Failed or unperformed mandatory checks leave the update
unverified and block landing. Preserve the diff and report failure; do not
roll back unrelated work or claim success. A rerun should make no further
changes and its applicable drift check should pass before calling the update
idempotent.

The handoff reports the old and new SHAs, the check results and the update's
actual state: **landed** (remote target branch verified to record the new
pin), open pull request with its remaining checks or approvals, local-only
and uncommitted, or blocked with its failed check or blocking paths.

Do not start a delegate, new session, or work in another project to avoid an
owner choice. For cross-project changes, follow the consumer's merged policy:
identify the destination and benefit, then offer both a dedicated-session
handoff and continuing here with explicit authorization. Updating a consumer
pin is distinct from editing the shared library source.
