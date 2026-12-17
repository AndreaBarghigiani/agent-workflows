---
name: setup-basic-memory
description: Guide the reviewed edit of a consumer project's Basic Memory routing block in AGENTS.md, and check that Basic Memory's own skills match the server's release. Use after workflow installation or independently when enabling memory later; registering the MCP server belongs to configure-mcp, and it does not deploy the service.
---

# Set up Basic Memory

Configure native Basic Memory for an existing consumer installation. Read the
consumer root `AGENTS.md`, the recorded capability choice in
`.agent-workflows-capabilities.json`, and
[`configuration contract`](../../../docs/memory/configuration.md). Preserve
existing routing, installed skill links, local overrides, client settings, and
unrelated work. If a setup was interrupted, continue from the established
choice and artifacts; do not ask the owner to repeat a choice that is already
recorded.

Confirm the project identity, read scopes and write scope from existing
configuration or explicit choices. Do not guess a project from a directory
name, trust or change a service default, or infer write authorization from
routing. Read the guide for each selected client:
[Codex](../../../docs/codex.md), [Claude Code](../../../docs/claude.md), or
[OpenCode](../../../docs/opencode.md).

Enable the capability through the normal installer: record the reviewed choice
with `node .agent-workflows/bin/agent-workflows.ts install --project . --memory
enabled` (add `--claude-skills` when the owner selected the Claude adapter). It
links this skill like any other toolkit skill, and `install --check` verifies the
link; no separate memory command exists. Setup never stages or commits.

The routing lives in a short managed block of the tracked root `AGENTS.md`: the
single routing source, shared by every checkout and linked worktree, with
nothing generated or copied. You guide a reviewed edit of it; no command writes
or parses it. Follow the
[routing reference](references/agents-md-routing.md): the shipped block names
`write_project`, `search_projects` and `related_projects` beside a short policy,
and an existing reviewed block (current, outdated pointer or customized) is
handled in place there. Take every scope from the owner or existing
configuration; never infer a vault name, project or write access. Tell agents to
pass `project` explicitly on every scoped Basic Memory MCP call. The block
commits vault names, so in a public repository or where they are private, omit
it, keep a local note, or decline the capability. Leftover `.agents/memory/`
files from the earlier model are never read; see the migration guide below.

Basic Memory's own skills (`memory-notes`, `memory-capture`, `memory-continue`,
`memory-schema`) are not part of this library. Read
[installing Basic Memory's skills](../../../docs/memory/upstream-skills.md) and
check the project's `skills-lock.json` for those four skills and the upstream
ref they were installed from. Report each as installed, missing, or installed
with no recorded ref. Compare the ref with the server's release when that
release is known; report a mismatch as a stop, and an unknown release as
unverified. The owner reads the release on the service host. Never take it from
the MCP handshake, which announces a different version, and never guess it.
During setup and during Basic Memory server or upstream-skill upgrades, run the
local read-only compatibility check, always passing the release:

```sh
node .agent-workflows/bin/agent-workflows.ts memory_preflight --project . --server-release <version>
```

It classifies the state as `compatible` (exit 0), `incompatible` (exit 3) or
`unknown` (exit 4): `incompatible` is a stop to report, and `unknown` is
unverified, never a pass. Without `--server-release` the verdict is `unknown`.
Installing or replacing the skills runs an external installer and writes
project files, so do it only when the owner asks. Tool names and arguments come
from the deployed tool schemas and differ between releases; see the
[compatibility contract](../../../docs/memory/compatibility.md).

Use the [standard schema definitions](references/basic-memory-schemas.md).
Inspect the `Decision` and `Pattern` schemas in the configured project using the
client's native MCP tools when available. Read existing definitions before any
change; preserve project-specific schemas and report differences for
reconciliation. Creating a missing schema is a remote write and requires existing
explicit write authorization for that project. Use the upstream `memory-schema`
skill, when installed, once creation is authorized. If MCP access is unavailable, report local installation separately
from unverified memory connectivity. If write authorization is absent, report
schema creation as incomplete and leave existing remote data untouched.
After schema read-back, validate existing notes of those types in the configured
project when such notes are available. Keep validation in `warn` mode;
validation does not authorize schema or note writes. Report four outcomes
separately: no schema defined, a schema with no notes of that type, notes that
fail validation, and a check that could not run. A server that refuses
validation because no schema exists is reporting a missing schema, not a
validation result.

Verify the selected skill links with the installer's `--check` (the same flags
as the install), and read the `AGENTS.md` block back after the reviewed edit. A
failed check names the exact missing, stale or conflicting link and prints its
repair command; the block is the owner's reviewed text, so a customized block
needs a reviewed decision, not a command. A local check is not evidence about
MCP connectivity. Verify
project-scoped MCP access and schema read-back separately when the client exposes
the tools. Do not claim memory readiness from installed files alone. Report each
unavailable check and its reason; an incomplete memory result does not undo a
valid workflow installation.

Register or align the Basic Memory MCP server with the
[`configure-mcp`](../configure-mcp/SKILL.md) skill, the same T3-first flow as
every other service: T3 Code's own registration tools in T3, the client's own
CLI outside it. Inspect each selected client's effective MCP configuration and
exposed tools before any change; reuse a matching connection, refuse a
conflicting one, and configure a missing one only with explicit authorization
for that client, scope, server name, and endpoint. The
[client connection reference](references/client-connection.md) holds the
standalone rules and the missing-tool checklist. Discovery belongs to setup and
troubleshooting; routine memory work and updates do not repeat it.

For legacy hooks or policy, preserve all state and follow the specific
[`migration procedure`](../../../docs/memory/migration.md) before editing the
routing. Routine
library refreshes belong to `update-agent-workflows` and do not require
`memory_preflight` to pass. Client MCP configuration changes happen only under
the authorization described above. This skill never authenticates, changes
service authentication, deploys a server, writes unrelated notes, stages, or
commits.

For Claude consumers, `--claude-skills` on the installer's install and
`--check` commands mirrors this skill into `.claude/skills`. It does not
configure MCP. The installer does not record or replay Claude Code's auto-memory opt-out: an
owner who wants it off in this checkout sets `autoMemoryEnabled: false`
directly in `.claude/settings.local.json` (untracked) or
`.claude/settings.json` (tracked). See
[Claude auto memory](../../../docs/claude.md#claude-auto-memory) for
precedence and the documented-versus-observed boundary.

Use the shared [installation and Basic Memory readiness reporting contract](../setup-basic-memory/references/readiness-reporting.md) for handoffs. Report observed local and live evidence separately; an update requires no live memory probe.

For Claude memory connection scope, fresh-session project reads, and an
authorization-aware connection handoff, follow [Claude Basic Memory guidance](../../../docs/claude.md#basic-memory-connection-and-verification). Keep discovery, the local block check, and actual Claude access evidence separate.
