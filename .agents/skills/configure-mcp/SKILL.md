---
name: configure-mcp
description: Check this project's MCP requirements and align selected services with Claude, Codex, OpenCode and Antigravity on this machine; check-only by default, edits only after explicit owner confirmation of a redacted plan.
---

# Configure MCP

Check which MCP services this project declares in
`.agents/mcp-requirements.json`, how the selected clients' project
configuration covers them on this machine, and — only after explicit owner
confirmation of a reviewed plan — apply the bounded edits that align the
selected services. Covered clients: Claude (`.mcp.json` plus the
`.claude/settings.local.json` approval signals), Codex
(`.codex/config.toml`), OpenCode (`opencode.json`), and Antigravity
(`.agents/mcp_config.json`, opt-in via `--clients`). The manifest contract is
documented in [MCP service requirements](../../../docs/mcp-requirements.md);
all work goes through the deterministic helper
[`scripts/mcp_configure.ts`](../../../scripts/mcp_configure.ts).

## Check only (default)

The check path is the default and writes nothing — no configuration,
installation or authentication changes, ever:

```bash
node bin/agent-workflows.ts mcp_configure check --root . \
  --clients claude,codex,opencode,antigravity [--mapping FILE] [--machine FILE]
```

`--mapping` is a JSON file holding the owner's confirmed
service→client→registration names (`{"service-id": {"claude": "name"}}`);
`--machine` is a JSON descriptor naming the environment variables and
executables present on this machine and the resolved `local_config_ref`/
`command_ref` details. Both contain names and pointers only — never values.
Without a mapping, matching registrations surface as unconfirmed candidates.

When no reviewed `--machine` file exists, use the read-only discovery
inventory's generated descriptor rather than writing one by hand. The full
inventory embeds it as `machine`; `--format machine` prints only that
descriptor, so Bash process substitution can feed it without creating a
file:

```bash
node bin/agent-workflows.ts mcp_configure check --root . \
  --clients claude,codex,opencode,antigravity [--mapping FILE] \
  --machine <(node bin/agent-workflows.ts mcp_configure discover --root . --format machine)
```

Inspect the full inventory separately when registration scope, shadowing or
parse state matters:

```bash
node bin/agent-workflows.ts mcp_configure discover --root . --format json
node bin/agent-workflows.ts mcp_configure discover --root . --format summary
```

Discovery is read-only and never launches clients or MCP servers. It checks
referenced environment variables by name only and redacts env/header values,
URL userinfo/query material and private endpoint hostnames. Machine-local
`local_config_ref` details that cannot be represented as names or references
still need an owner-reviewed descriptor file.

Report each declared service per client with its state:

- `satisfied` — configuration covers the declared connection.
- `proposed` — an actionable candidate or missing registration; nothing is
  confirmed or applied yet.
- `conflict` — same-name clash, auth mismatch, duplicate or shadowed
  registrations, explicit disables: requires explicit owner resolution.
- `missing-executable` — the launch command does not resolve here.
- `auth-unverified` — credentials are referenced; login and read access are
  unverified (see reporting rules).
- `unsupported` — transport or syntax the client cannot express.
- `unknown-inspection` — the registration cannot be classified; reported as
  unknown, never as missing.

## Authorized setup

Setup runs only when the owner asks to align services, and proceeds as a
recorded sequence:

1. Run `check` and read the results.
2. Propose a mapping: reuse matching registrations under their existing
   names (never rename), or plan new entries for uncovered services.
3. The owner confirms the selections and mapping; record them in the JSON
   input files.
4. Build the redacted plan:
   `node bin/agent-workflows.ts mcp_configure plan --root . --clients ... \
   --mapping FILE [--machine FILE] [--selections FILE] [--external FILE] \
   --out PLAN`.
   It contains translated entries, approval additions, destination digests,
   destination inspection, evaluated `--external` proposals and conflicts —
   names and pointers only. Machine-local `local_config_ref` endpoints stay
   as `<local_config_ref:...>` placeholders, and path-bearing or URL-bearing
   stdio `command_ref` commands stay as `<command_ref:...>` placeholders;
   neither private value appears in plan output.
5. Before asking for confirmation, show every harness's selected service,
   resolved destination, tracked/ignored Git status (`tracked`, `ignored`
   plus source, `untracked` or `not-git`) and a redacted change summary.
   Verify the real destination independently of the client's scope label:
   Claude `local` writes to `~/.claude.json`, not the checkout; Claude Code
   project registration must use `.mcp.json`. For supported clients
   (`claude`, `codex`, `opencode`, `antigravity`) always use this helper.
   For a client outside the helper, require explicit evidence of a
   compatible checkout-scoped format and a verified destination inside the
   checkout, and include the proposal in `--external FILE` so `plan`
   evaluates it (`proposed`, `unverified`, `rejected-outside-checkout`,
   `rejected-git-boundary` or `use-helper`) in this same reviewed plan;
   any unverified or rejected external proposal refuses `apply`, and the
   helper never translates outside-helper clients. Report unsupported or
   unverified harnesses explicitly; never step outside the plan to run a
   client CLI or edit home files.
6. The owner reviews the plan: sets `"confirmed": true` and records a
   `resolution` (`keep`, `reenable`, `replace` or `add`) on every
   `conflict-needs-resolution` action.
7. Apply: `node bin/agent-workflows.ts mcp_configure apply --plan PLAN --confirm \
   [--machine FILE]`. `--confirm` is the recorded explicit go-ahead after
   owner review. Supply `--machine FILE` when the plan carries
   `local_config_ref` or redacted `command_ref` placeholders. Use the
   owner-reviewed descriptor from planning because discovery-generated
   descriptors may omit these values. The helper resolves machine-local
   values only into the write payload, never back
   into the refreshed plan. The helper re-reads every destination and
   refuses the whole plan — zero writes — on a stale digest, a missing
   confirmation, an unresolved conflict, an unresolved or rejected external
   proposal, a malformed plan or a checkout-boundary violation. A successful
   apply refreshes the plan file's digests and applied markers, so
   re-running it is a verified no-op.

## Authorization

- Prior alignment, earlier runs, tracking state and installed files are
  never authorization. The confirmed plan alone authorizes the bounded
  edits it describes; nothing else writes.
- Never copy credential or environment values, tokens or session state —
  entries reference credential names only, in each client's native syntax.
- Introduce no broad grants: approvals stay scoped to the selected
  registrations (`mcp__<name>`); the helper reports but never creates an
  `enableAllProjectMcpServers` grant, and explicit disables need a recorded
  resolution.
- Codex trust stays a separately reported prerequisite; global trust
  settings are not edited. Home-folder client configuration is out of
  scope.
- Writes stay inside the checkout. Use `.mcp.json` for Claude Code project
  registration; reject Claude `local`/`user` `~/.claude.json`, absolute or
  parent-escaping destinations, symlinked parent directories that escape the
  checkout, existing or dangling symlinks into `$HOME`, and symlink loops
  before any write.
- Keep private endpoints, private stdio `command_ref` commands/paths and
  credential values out of tracked files and plan output. Inside a Git
  repository, generated files carrying machine-local `local_config_ref`
  endpoints or resolved `command_ref` commands must be ignored by a
  repository `.gitignore` (commit it so fresh checkouts inherit the rule);
  tracked, unignored, `.git/info/exclude`-only and global-only-excluded
  destinations are refused. Outside a Git repository (`git_status: not-git`),
  Git tracking and ignore checks are unavailable and reported as `not-git`.
  Preserve unrelated registrations and settings byte-for-byte unless the
  reviewed plan explicitly changes them.

## Reporting

- Report **registration**, **trust or approval**, and **live project
  access** as three distinct states. Authentication state is unverified
  unless the owner separately requests a live check; report that check
  separately with its own evidence. A registration is not proof of an
  authenticated session, approval is not proof of trust, and login success
  is distinct from read access to the intended account or project. A live
  read always requires separate authorization.
- Distinguish prerequisites (missing executable, absent environment
  variable, Codex project trust) from authentication guidance (log in,
  complete the interactive OAuth flow — never copy tokens).
- An optional service's failure leaves unrelated work usable; report it
  without blocking.
- An absent manifest means the project declares no MCP requirements:
  report exactly that and never invent requirements.
- Fields a translation cannot carry are reported by name, not dropped or
  guessed; unsupported syntax refuses rather than rewriting.

For migration scenarios — mixed generated/consumer-owned entries, files
becoming tracked, deselection and rollback, interrupted operations and
two-machine onboarding — follow
[docs/mcp-configure-migration.md](../../../docs/mcp-configure-migration.md).

This skill never authenticates, deploys a server, edits home-folder
configuration, performs live verification on its own initiative, or
commits. For Basic Memory's own profile-driven routing flow, use
`setup-basic-memory`; `configure-mcp` covers the general service set.
