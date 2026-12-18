---
name: update-agent-workflows
description: Adopt an explicitly reviewed agent-workflows revision, refresh an existing consumer installation, and land the pin through the consumer's authorized path. Use for routine pin updates, not initial setup or library source changes.
---

# Update agent workflows

Refresh an existing consumer's pin and toolkit installation after its target
revision is agreed. Read the consumer root `AGENTS.md`, relevant engineering
docs, the current library's setup instructions, and [the update procedure](references/update-procedure.md).
Use its [provider discovery and selection guidance](references/provider-selection.md)
when an update mentions an execution harness or provider.
Use the consumer's check guidance to resolve exact required commands, context
and scope. When a repository-wide formatter is configured, give the owner the
[files it should skip](../../../docs/consumer-checks.md#files-a-formatter-should-skip);
never edit its configuration. Preserve local work, recorded capability choices, routing and
overrides. A pin update
does not authorize editing shared-library source or another project.

The pinned dispatcher plans the refresh:

```sh
node .agent-workflows/bin/agent-workflows.ts update plan --json
```

It reads the pin, the library checkout, installed links and recorded
choices, then names the install flags and follow-up commands for this
checkout. It writes, stages and checks out nothing. With
`--target <rev>` it fetches that revision into the library from the
consumer's recorded submodule URL and names the URL; a partial clone may
also download missing objects from its own remote, as any Git command
does. A nonzero exit
means stop: report the plan's reasons to the owner and do not work around
them. Run the plan before changing anything and again after adopting the
target, so the destination revision's rules decide the flags. Show the owner
the exact planned pin and installation edits for review; accepting them
approves the refresh and — unless the owner asks to keep it local-only — its
scoped commit. Present the plan's
Git findings with it, even when there are none; they never block the update
or authorize a repair.
The existing `install` and `t3_readiness` commands remain
the writes (there is no memory setup command; `install` links the memory
setup skill for an enabled choice); run the ones the plan names only after the owner has accepted
the plan. In a T3 Code session, run the
[drift check](#drift-check-in-t3-code) between that acceptance and `install`.
The plan's Basic Memory compatibility notice is strictly
advisory: routine pin updates never require `memory_preflight` to pass and
never block on an unverified `skills-lock.json` state.
`memory_preflight` is run only during `setup-basic-memory` or Basic Memory
server/upstream-skill installs and upgrades, using an owner-confirmed
`--server-release`. Never take the release from the MCP handshake and never
guess it.

What stays with you and the owner, never the command: choosing the target
(an agreed reviewed revision, a tag resolved to its SHA, or an explicit
request for latest `main`), which authorizes the plan's fetch of it; the pin adoption, the
scoped commit and any repair; answering the plan's owner questions; reviewing
drifted policy text and migration notes; and the handoff. If target,
boundaries, or conflicts are ambiguous, stop before dependent mutation and
give the owner the evidence and a handoff choice. Keep the original branch
and local commits; never reset, clean, stash, force, or switch branches to
bypass a refusal, and never delete markers or bypass installer protection.
Existing links to skills the destination no longer ships are reported for
review, never silently deleted; the installer removes only what it can prove
and reports it with `retired:` or `preserved:` lines. For legacy memory
state use the specific [memory migration procedure](../../../docs/memory/migration.md).
The harness owns workspace binding and worktree lifecycle; see the
[fresh checkout guidance](../../../docs/worktrees.md).

The consumer-owned `.agents/delivery-profiles.json` is preserved byte-for-byte
on every update. When the plan offers it, ask the owner; on acceptance add
`--delivery-profiles`. After the update completes, give the same completion
explanation setup gives: what the file controls and that a missing or empty
file uses the shipped agent defaults, linking the documented example, schema,
and guided interactive flow in [delivery profiles](../../../docs/delivery-profiles.md).

T3 Code worktree setup is an independent opt-in; a routine refresh never
changes its recorded choice. For a separately requested enablement, use the
[T3 Code worktree setup guide](../../../docs/t3-checkout-readiness.md); it
does not require changing the pin. For a T3-enabled consumer, the plan's
registration follow-up is part of verification: capture the effective action
list as documented outside the checkout, check it with
`--registration-evidence`, and delete the evidence file afterwards. A bare
`--check` warning means registration is unverified, never confirmed.

Approval of the exact target and planned changes carries the routine update
through landing: the refresh, a scoped local commit of the gitlink and its
tracked refresh changes, and the consumer's authorized path — a pull request
where its branch rules require one, a direct push only where they permit it
and the owner authorized it. An explicit local-only request leaves the
refreshed result staged and uncommitted for inspection instead. Verification
that requires the committed pin uses the scoped commit; a failed required
check blocks landing and leaves the result for diagnosis. Follow the
consumer's branch rules; do not stage, commit, push or publish anything
outside the update's own paths, and do not update unrelated consumers without
authorization. Report old and new SHAs, the resulting diff and actual check
evidence; report the update landed only after the consumer's remote target
branch records the intended SHA.

Use the shared [installation and Basic Memory readiness reporting contract](../setup-basic-memory/references/readiness-reporting.md) for handoffs. Report observed local and live evidence separately; an update requires no live memory probe. A routine update preserves existing client MCP connections and never adds, removes, or re-scopes them; connection setup belongs to `configure-mcp`, including any alignment the owner approves after the [T3 drift check](#drift-check-in-t3-code).

For Claude memory connection scope, fresh-session project reads, and an
authorization-aware connection handoff, follow [Claude Basic Memory guidance](../../../docs/claude.md#basic-memory-connection-and-verification). Keep discovery, the local block check, and actual Claude access evidence separate.

## Drift check in T3 Code

Run this only when T3 Code's tools such as `orchestrator_capabilities` are
available. Outside T3 Code, query nothing and add no prompt: the plan's notes
and owner questions apply unchanged.

After the owner accepts the plan, and before `install`:

1. Read the inventory with `orchestrator_capabilities` and the T3 version with
   `t3_environment_read` (`serverVersion`). A provider's default listing is
   shortened: when `omittedModels` is nonzero, complete it with the bounded
   search in
   [capability inventory details](../inventory-delivery-capabilities/references/capability-inventory.md)
   before any comparison, and use the completed inventory for the drift
   comparison, the withdrawal confirmations and any baseline refresh. Classify
   providers with the
   [setup mapping table and its rules](../setup-agent-workflows/SKILL.md#install-in-t3-code).
2. Compare with the recorded setup: the mirrors behind the plan's
   `--codex-agents` and `--claude-skills` decisions, the inventory baseline
   `.agent-workflows-inventory.local.json` that setup records, the
   providers and models in `.agents/delivery-profiles.json`, and
   `.agents/mcp-requirements.json` against `t3_mcp_servers_read` (environment
   and project entries). Compare provider and model drift as exact
   provider-instance and model pairs in both directions: a pair the baseline
   lacks is an addition; a pair the baseline observed that the inventory no
   longer lists is a withdrawal. Without a baseline there are no historical
   comparisons, so the pair comparison cannot run: say in the summary that no
   baseline exists and that creating one is deferred to setup, and never record
   one during an update. The checks that do not need it still run: harnesses
   added or removed against the recorded mirrors, the delivery-profiles content
   and the MCP requirements.
3. Report a drift summary that names the T3 version, even when nothing drifted:
   a new T3 release can change behavior such as MCP scope.
4. Put each drift to the owner as an explicit question; an unconfirmed
   withdrawal is only reported. Declining, or no answer, is a no-op for that
   drift: change no file, link, registration or recorded choice for it, keep the
   plan's flags and continue the update. A decline never blocks or aborts it.
   The decline is not stored, so a later update asks again.

   One rule decides the baseline. Refresh an existing baseline from the current
   inventory exactly once, and only when there was drift and the owner
   explicitly accepted every drift question. If any drift was declined, went
   unanswered or stays unresolved, including mixed answers, keep the entire
   baseline byte-for-byte unchanged, or absent when none exists. An unconfirmed
   withdrawal is unresolved drift. When nothing drifted, leave the baseline
   untouched.

   A refresh uses the results of the bounded search and carries each provider's
   partial marking and remainder forward. It never removes a pair the previous
   baseline observed solely because this run's discovery did not list it; a pair
   leaves the baseline only when the owner explicitly confirmed its withdrawal
   in the accepted answers. The baseline records observations, never decisions.

The drifts:

- **Harness added**, where a detected harness needs a mirror the project lacks:
  offer to add it. On yes, append its flag to the `install` and `install
  --check` commands. This is also the plan's `claude-skills` question: ask once,
  including any refusal it carries. A partial profile selection that the plan
  preserves counts as a mirror already present.
- **Provider or model added**, where the inventory lists a provider or model
  pair the baseline does not: say what appeared, with the T3 version. When the
  baseline marks that provider partial, a listed model may be newly offered or
  only newly visible; say which you cannot tell. Offer to review it with
  [`configure-delivery-profiles`](../configure-delivery-profiles/SKILL.md);
  declining changes nothing, and step 4 decides the baseline.
- **Harness removed**, where a mirror exists but every provider of its kind is
  absent or disabled: offer to retire the mirror and its links, noting that a
  tracked mirror is shared with every clone and another machine may still use
  it. A provider that is only unable to run child tasks is reported, not offered
  for retirement. On yes, drop the flag from both commands and remove only
  toolkit-owned links, judged the way the installer and `update plan` judge a
  managed link: the symlink's parent must resolve inside the consumer root and
  outside the consumer's Git storage and the pinned library checkout, the
  symlink must resolve to the same-name path in the pinned library's mirror
  folder, and its name must belong to the toolkit set that flag installs (the
  installed skills for `.claude/skills`, the shipped profiles for
  `.codex/agents`). A link that fails any of these checks — for example one
  resolving into the library under another name — is kept and reported as a
  conflict. Show the exact unlink list in the retirement question and recheck
  every resolved path immediately before unlinking; remove only what the owner
  approved there. Keep real files, other links, `.agents/skills` and
  `CLAUDE.md`; if `.claude/skills` is itself a link or the same folder as
  `.agents/skills`, remove nothing there and report it. When retiring Codex
  profiles from a consumer with T3 worktree setup, also edit `profiles` in
  `.agent-workflows-t3.json` under review — only for the retirements the owner
  approved — or fresh worktrees restore the links.
  Tracked removals belong to the update's scoped commit.
- **Model withdrawn**, where the baseline observed a provider and model pair
  the completed inventory no longer lists. Confirm a doubtful pair with
  `orchestrator_capabilities` searched for the exact provider-instance and
  model pair; when discovery cannot confirm the withdrawal, report it as
  unconfirmed and offer no edit. Put every other withdrawal to the owner as a
  drift question that asks them to confirm it, whether or not a profile names
  the pair. When `.agents/delivery-profiles.json` names the pair, also offer
  [`configure-delivery-profiles`](../configure-delivery-profiles/SKILL.md); the
  update itself never edits that file. Declining changes nothing, and step 4
  decides the baseline.
- **MCP drift**, where a declared service has no matching registration or its
  registration differs: offer the T3 Code alignment in
  [`configure-mcp`](../configure-mcp/SKILL.md), which owns confirmation, scope
  and caveats. With no manifest, report that nothing is declared. Leave
  registrations the manifest does not declare alone.
