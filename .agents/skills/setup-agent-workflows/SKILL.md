---
name: setup-agent-workflows
description: Inspect a consumer and install the versioned toolkit with shared policies and required check guidance. Use for initial setup or completing an interrupted setup; use update-agent-workflows for routine refreshes and setup-basic-memory for memory configuration.
---

# Set up agent workflows

Use this skill to adopt the shared workflow library in a consumer project. Inspect
the root `AGENTS.md`, library location and pin, installed skill links, reference-only
pointers, local overrides, and existing setup state before making local changes.
Preserve overrides, routing, and unrelated work. Do not change the library pin
implicitly.

Consumers do not select individual skills. The pinned library version defines the
standard toolkit: installed links and `distribution: reference-only` pointers follow
the library's frontmatter (see
[`skill distribution`](../../../docs/skill-distribution.md)). Basic Memory is one
optional capability recorded per consumer in
`.agent-workflows-capabilities.json` (`{"schema_version": 1, "memory": "enabled" |
"declined"}`); it is not a skill-selection manifest.

If the consumer is already configured, resume its established choices from the
capabilities file and existing artifacts. Missing memory configuration alone is not
evidence that the owner declined Basic Memory. When no choice has been made in this
session or existing project configuration, explain the optional capability, ask
whether to include Basic Memory, and record the answer by running the consumer's
reviewed library helper with `--memory enabled` or `--memory declined`. A decline
completes issue-only setup without requiring MCP access, memory skills, discovery
pointers, memory routing, or memory-specific guidance. If enabled, complete
installation and then invoke `setup-basic-memory`; report workflow installation and
memory readiness separately. Memory can also be enabled later on an existing
consumer.

For a first-time installation, use the consumer's reviewed library helper from its
root. In a T3 Code session, derive the harness flags as described in
[install in T3 Code](#install-in-t3-code); the commands below show the explicit
form:

```bash
node .agent-workflows/bin/agent-workflows.ts install --project . \
  --memory <enabled|declined> --codex-agents
node .agent-workflows/bin/agent-workflows.ts install --project . \
  --memory <enabled|declined> --codex-agents --check
```

The helper derives the toolkit itself; never pass `--skills` (old selections are
rejected with migration guidance). It adds shared collaboration guidance while
preserving existing instructions and removes only an exact recognized legacy
worktree policy block. Customized, malformed or duplicate legacy blocks require a
reviewed edit. The harness owns workspace binding and worktree lifecycle; see the
[fresh checkout guidance](../../../docs/worktrees.md). Reference-only skills stay
in the library; the helper maintains their managed pointer block in the consumer's
root `AGENTS.md`, and the agent reads their instructions there at the pinned
revision when needed. When no choice is recorded and `--memory` is omitted, the
helper installs the issue-only toolkit and says so; it never enables memory
silently. An existing choice that differs from `--memory` is a reported conflict,
not something the helper overwrites.

The helper keeps a registered library submodule detached at the consumer's
recorded pin. `git submodule update --init` already produces that state;
`git submodule add` leaves the clone attached to a branch at the same
commit, which the helper normalizes by detaching in place — the branch is
preserved, never moved or deleted. A dirty checkout, an unstaged pin
difference, or local commits ahead of the recorded pin stop the helper
before any change with the required remedy; `--check` reports an attached
checkout without touching it. A standalone or copied library (no consumer
gitlink) is outside this contract and keeps its checkout state, including an
attached development branch.

For Claude Code, add `--claude-skills` to both commands. It mirrors the same installed toolkit into `.claude/skills`, the only project location Claude Code reads for skills; it is opt-in and never overwrites existing files. Claude instruction loading and the upgrade path for existing consumers are in [Claude Code setup](../../../docs/claude.md).

Delivery profiles are a separate opt-in for per-role model selection during `deliver-issue` coordination. When `.agents/delivery-profiles.json` is missing, explain that it maps the implement and review roles — plus the optional orchestrator role `deliver-milestone` uses for per-issue coordinators — to a provider, model and optional reasoning effort, and ask the owner whether to create it. On acceptance add `--delivery-profiles` to the install and `--check` commands; the helper creates the file containing only `{}`. Declining is fine, leaves the shipped agent defaults, and is not recorded. An existing file is consumer-owned and preserved byte-for-byte — valid, customized or invalid; the helper never populates, replaces or repairs it. After setup completes, explain what the file controls, that a missing or empty file uses the shipped `.codex/agents` profile defaults, and link the documented example, schema, and guided interactive flow for choosing real values in [delivery profiles](../../../docs/delivery-profiles.md).

Discover required lint and formatting checks for both issue-only and
memory-enabled consumers from their root and path-specific `AGENTS.md`,
engineering docs, and tooling configuration. Follow
[`consumer check guidance`](../../../docs/consumer-checks.md); report exact
commands, execution context, scope, conflicts, or missing declarations. When a
repository-wide formatter is configured, give the owner the
[files it should skip](../../../docs/consumer-checks.md#files-a-formatter-should-skip);
never edit its configuration. Do not install tools or rewrite consumer policy.

This library's GitHub issue workflow requires configured `gh` access. Check
`gh auth status` and a targeted read such as `gh issue view <number>
--repo OWNER/REPO` when setup needs to establish readiness; keep output free of
credential values. Report repository/account context and any read-access gap.
A signed-out browser alone is not a blocker. Do not install `gh` or change
authentication implicitly. This prerequisite does not govern other services or
capabilities the consumer documents.

If setup was interrupted, compare current files with the derived toolkit and the
recorded capability choice, then resume without replacing established choices.
Unexpected local files and links are reported to the owner; they are never
removed implicitly and never define the future toolkit. A failed `--check`
names the affected file, link or managed-block markers and either prints a
deterministic repair command or identifies the reviewed input required;
customized or malformed managed blocks always need a reviewed edit, never an
overwrite. A successful unchanged
rerun should be idempotent. Keep installation results distinct from whether
optional memory is ready; missing MCP access or schema-write authorization leaves
a precise memory setup gap without invalidating a valid workflow installation.

Offer optional T3 Code worktree setup only when no choice has been recorded.
Persist an explicit enabled or declined choice in the consumer's
`.agent-workflows-t3.json`; a decline requires no T3 connectivity. For enabled
consumers, review the consumer-specific base and profiles,
then use the pinned library's
[`T3 Code worktree setup`](../../../docs/t3-checkout-readiness.md) guide. Its
expected skill set is derived from the same toolkit; older configurations with an
explicit skills array are accepted but ignored. This is separate from ordinary
installation and later pin updates. Generating `t3.json` does not register an
effective project action; explain the GUI import and verify each readiness
milestone separately.

For detected legacy memory hooks, memory policy blocks, custom installation
state, or pre-toolkit `--skills`-based selections, preserve them and hand off to
the specific procedure in [`migration`](../../../docs/memory/migration.md).
Migration is not ordinary first-time setup. Routine reviewed library updates
belong to `update-agent-workflows`.

Setup creates local changes for review. It does not stage or commit, change client
MCP settings, deploy services, authorize remote writes, or perform tracker edits.
In T3 Code, the only MCP writes are the registrations the owner approves in the
[T3 install](#install-in-t3-code) alignment step.


Use the shared [installation and Basic Memory readiness reporting contract](../setup-basic-memory/references/readiness-reporting.md) for handoffs. Report observed local and live evidence separately; an update requires no live memory probe.

## Install in T3 Code

When T3 Code's tools such as `orchestrator_capabilities` are available (load a
deferred tool before calling it absent), derive the harness flags instead of
asking the owner to type them. The rest of this skill still applies.

Outside T3 Code (terminal, SSH, CI), skip this section: the explicit
`--codex-agents`, `--claude-skills` and `--memory` flags remain the documented
zero-code path, with no inventory query or harness question. Take that path too,
and say why, when the inventory cannot be read.

1. **Read the inventory** with `orchestrator_capabilities` (each provider's
   `providerInstanceId`, `driverKind`, `displayName`, `canRunChildTask` and
   `constraints`) and the T3 version with `t3_environment_read`
   (`serverVersion`).
2. **Map the providers** with the table and rules below, and show the result
   with the T3 version: detected harnesses and the flag each needs, unmapped
   providers and disabled ones.
3. **Ask one optional question** through T3's question flow: "Detected
   harnesses: <list>. Exclude any for this project?" Naming none, or declining
   to answer, keeps every detected mirror.
4. **Run the installer** and its `--check` with the flags of the harnesses that
   remain, plus the memory choice, recorded or asked as above. Keep the flag of
   any mirror the consumer already has; retiring one belongs to the
   [update drift check](../update-agent-workflows/SKILL.md#drift-check-in-t3-code).
5. **Align MCP services** by following the T3 Code alignment in
   [`configure-mcp`](../configure-mcp/SKILL.md): read
   `.agents/mcp-requirements.json`, compare it with `t3_mcp_servers_read`,
   propose changes, apply only the entries the owner approves with
   `t3_mcp_server_update`, and report the sign-ins still needed. That skill owns
   the scope rules and caveats.
6. **Record the baseline** in `.agent-workflows-inventory.local.json` at the
   consumer root: an untracked, machine-local file this flow owns, recorded once
   by setup. When one already exists (re-setup), leave it byte-for-byte
   unchanged and report it. It holds a schema version, the T3 `serverVersion`,
   and for every provider its `providerInstanceId`, `driverKind`,
   `displayName`, `canRunChildTask` and its model IDs. The default listing is shortened: a provider's visible total is
   the models shown plus `omittedModels`, so for a provider with omitted models
   run the bounded search in
   [capability inventory details](../inventory-delivery-capabilities/references/capability-inventory.md)
   before recording, and when the search still cannot reach the total, record
   the provider as partial with the remainder. Record only exact model IDs the
   inventory actually showed, never invented ones. Updates diff their inventory
   against it, so a fresh clone on another machine starts without one until
   setup records its own there. Never commit it and never store decisions in it;
   it records what was observed. Updates never rewrite it as a side effect; any
   later refresh happens only through the decision rule of the
   [update drift check](../update-agent-workflows/SKILL.md#drift-check-in-t3-code).
7. **Report** the T3 version, the harnesses detected, excluded and unmapped, the
   derived flags, the memory choice, the MCP outcome and the baseline file.

| Provider in `orchestrator_capabilities` | Installer flag | Reason |
| --- | --- | --- |
| `driverKind` `claudeAgent` | `--claude-skills` | Its children are Claude Code sessions, which read `.claude/skills`. |
| `driverKind` `codex` | `--codex-agents` | Its children are Codex sessions, which use `.codex/agents`. |
| `driverKind` `opencode` | none | Reads `.agents/skills` natively. |
| `driverKind` `grok` | none | No checkout artifacts; skipped. |
| `driverKind` `acpRegistry` with `displayName` `Devin` | none | No checkout artifacts; skipped. |
| `driverKind` `antigravity` | none | No checkout artifacts; skipped. |
| Anything else | none | Unmapped: report it and continue. |

- A provider whose `constraints` include `Provider instance is disabled.` is not
  detected.
- A flag needs at least one detected provider of its kind with
  `canRunChildTask: true`. Report a detected provider that cannot run child
  tasks, with its constraints, and derive nothing from it.
- Match only these fields, never model names: one harness can list another
  vendor's models.
- Never guess an unmapped or unknown provider into a row. Report its
  `providerInstanceId`, `driverKind` and `displayName`, and add no artifacts for
  it.

Choices are recorded as in any install: memory in the capabilities file and
harness mirrors as the links themselves, which later updates derive their flags
from. Exclusions are not stored. Another machine may detect a different set of
harnesses; say so in the report.
