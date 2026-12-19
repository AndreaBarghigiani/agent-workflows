## Drift check in T3 Code

Run this only when T3 Code's tools such as `orchestrator_capabilities` are
available. Outside T3 Code, query nothing and add no prompt: the plan's notes
and owner questions apply unchanged.

After the owner accepts the plan, and before `install`:

1. Read the inventory with `orchestrator_capabilities` and the T3 version with
   `t3_environment_read` (`serverVersion`). A provider's default listing is
   shortened: `omittedModels` counts the models not shown. Classify providers
   with the
   [setup mapping table and its rules](../../setup-agent-workflows/references/t3-install.md#install-in-t3-code).
2. Compare with the recorded setup: the mirrors behind the plan's
   `--codex-agents` and `--claude-skills` decisions, the providers and models in
   `.agents/delivery-profiles.json`, and `.agents/mcp-requirements.json` against
   `t3_mcp_servers_read` (environment and project entries).
3. Report a drift summary that names the T3 version, even when nothing drifted:
   a new T3 release can change behavior such as MCP scope. For each detected
   provider, show the models the default inventory listing shows and its
   `omittedModels` count next to the models `.agents/delivery-profiles.json`
   names for that provider.
4. Put each drift to the owner as an explicit question; an unconfirmed
   withdrawal is only reported. Declining, or no answer, is a no-op for that
   drift: change no file, link, registration or recorded choice for it, keep the
   plan's flags and continue the update. A decline never blocks or aborts it.
   The decline is not stored, so a later update asks again.

The drifts:

- **Harness added**, where a detected harness needs a mirror the project lacks:
  offer to add it. On yes, append its flag to the `install` and `install
  --check` commands. This is also the plan's `claude-skills` question: ask once,
  including any refusal it carries. A partial profile selection that the plan
  preserves counts as a mirror already present.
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
- **Model withdrawn**, where `.agents/delivery-profiles.json` names a provider
  and model pair the inventory does not list. Confirm each pair the inventory
  does not list with `orchestrator_capabilities` searched for the exact
  provider-instance and model pair; when the search cannot settle it, report the
  pair as unconfirmed and offer no edit. Put a confirmed withdrawal to the owner
  as a drift question and offer
  [`configure-delivery-profiles`](../../configure-delivery-profiles/SKILL.md); the
  update itself never edits that file. Declining changes nothing.
- **MCP drift**, where a declared service has no matching registration or its
  registration differs: offer the T3 Code alignment in
  [`configure-mcp`](../../configure-mcp/SKILL.md), which owns confirmation, scope
  and caveats. With no manifest, report that nothing is declared. Leave
  registrations the manifest does not declare alone.
