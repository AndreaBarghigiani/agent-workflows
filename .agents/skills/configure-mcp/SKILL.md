---
name: configure-mcp
description: Declare the MCP services a project's workflows need in the tracked `.agents/mcp-requirements.json` and align them with T3 Code registrations through T3's own tools after explicit owner confirmation, with a vendor-native client CLI fallback outside T3. Use to check, add or connect a project MCP service; Basic Memory is registered through this same flow, while setup-basic-memory guides the reviewed edit of its AGENTS.md routing block.
---

# Configure MCP

`.agents/mcp-requirements.json` is the tracked, portable declaration of the
MCP services a project needs. T3 Code owns registration and authentication:
it gives its agents the servers registered there, in every worktree. This
skill runs no toolkit command that parses or writes client configuration, and uses T3 or the client CLI to manage registrations. Basic Memory follows this
flow. `setup-basic-memory` guides the reviewed edit of its `AGENTS.md` routing block, checks skill
and release compatibility, and inspects existing client files for legacy hooks.

Read the consumer's `AGENTS.md` and the declaration first. The contract is
in [MCP service requirements](../../../docs/mcp-requirements.md). An absent
manifest means the project declares no MCP requirements: report exactly
that, and never invent requirements from the tools a session happens to
expose.

## Declare or add a service

Edit `.agents/mcp-requirements.json` directly. No formatter or
manifest-writing command exists. Draft the entry, show it to the owner
redacted, and write it after they agree:

- `id`, `purpose`, `required` and `workflows`.
- `guidance`: repo-relative paths to existing project documentation.
- `connection` (optional): a portable HTTPS `url`, or the name of a
  machine-local setting or environment variable (`local_config_ref`, or
  `command_ref` for stdio), plus the `auth` mechanism and, for an API key,
  the variable name in `credential_ref`.
- `verification`: one bounded read-only check, with `read_only: true`.

Never write a secret value, a private endpoint or a machine path into it.

Validate from the consumer root. Silence and exit 0 mean the manifest is
valid; otherwise it exits non-zero and lists the problems without printing a
rejected URL, credential reference or machine-local pointer:

```bash
node --input-type=module -e "import { load } from './.agent-workflows/scripts/mcp_requirements.ts'; try { load('.agents/mcp-requirements.json') } catch (e) { console.error(e.message); process.exit(1) }"
```

For another submodule path, replace `.agent-workflows` as described in
[dispatcher paths](../../../README.md#dispatcher-paths). The toolkit's
`validate` command checks the library checkout itself, so from a consumer it
does not check this file.

## Align in T3 Code (default)

Use this whenever the T3 tools are available.

1. **Read the manifest** and validate it as above.
2. **Read registrations** with `t3_mcp_servers_read`: without `projectId`
   for what the environment gives agents, and with the current project's
   `projectId` for its own entries. Secrets appear as `{ stored }`; do not
   try to reveal them.
3. **Compare and confirm.** A registration name may differ from the service
   `id`: match on the endpoint or ask, and never rename or replace a matching
   entry to make the names agree. Present what is missing or changed, with
   no secret values, private endpoints or machine paths:

   | Service | Required | Proposed action | Scope |
   | --- | --- | --- | --- |
   | `<id>` | required / optional | add / update `<name>` | project / all projects |

   Get the owner's explicit confirmation before any write. Ask for anything
   the manifest only names, such as the endpoint behind a
   `local_config_ref`.
4. **Choose the scope.** Project scope (`projectId` set) is the default.
   Without `projectId` the change applies environment-wide, to every project
   (the all-projects scope). Use it only after explicit owner confirmation,
   and warn first that it affects all projects in the environment. OAuth
   servers follow the same default: T3 `0.1.17` offers sign-in at project
   scope. Only on T3 `0.1.16` or earlier, where it does not, propose
   all-projects scope for an OAuth server from the start, with that
   confirmation and warning; see the
   [observed scope behavior](../../../docs/mcp-requirements.md#use-with-configure-mcp).
5. **Apply** the approved changes with `t3_mcp_server_update`, one server at
   a time, then re-read to confirm each. A remote server takes `url` (plus
   `headers` or `oauth`); a stdio server takes `command` (plus `args` and
   `env`). Write a secret as `${ENV_VAR}`, as `{ secretRef, prefix }` from
   `request_secret`, or as `{ stored: true }` to keep an existing one. T3 has
   no compare-and-swap write, so re-read just before writing and never force
   a write over a concurrent change: present the difference again. Remove a
   server (`server: null`) only when the owner asks for that.
6. **Report sign-ins** the owner still has to do.
7. **Verify, only with consent.** Run just the declared read-only check, in a
   session that has the registered tools.

## Outside T3

In a terminal, over SSH or on a VPS, in CI or with a standalone client, use
that client's own CLI, such as `claude mcp add` or `codex mcp add`:

1. Check the installed version's `--help` for syntax and scopes. Claude Code
   scopes, approvals and the verified command template are in
   [Claude Code setup](../../../docs/claude.md).
2. State the exact command, destination file and scope, preferring the
   project scope inside the checkout, and get the owner's confirmation before
   running it. A home-folder scope is the owner's own manual step.
3. Reference credentials by environment-variable NAME. Never copy a secret
   value into a command, file or message.
4. Verify with the declared read-only check in a fresh session of that
   client, with the owner's consent.

Do not list or health-check every configured server to find one, and do not
print raw client configuration, which can contain headers. This skill uses no
toolkit script to write or parse client files; other toolkit commands inspect
them read-only where documented, such as update plan's legacy-hook checks.

## Report and stay within authorization

- **Registered**, **signed in / authenticated** and **verified** (by a
  consented read-only live call) are three separate states. Never infer one
  from another; report what was not checked as unverified.
- Never sign in for the owner, store tokens or install host applications.
- An optional service that fails leaves unrelated work usable: report it
  without blocking.
- Change MCP servers for T3's agents with `t3_mcp_server_update`, never by
  editing `settings.json`.
- Never edit home-folder configuration.
- A declaration authorizes no write, sign-in or live read by itself.
