# MCP service requirements

An optional, consumer-owned `.agents/mcp-requirements.json` at the consumer
root declares which MCP services the project's workflows need. A client,
machine or fresh worktree can read it to identify the required services and
the prerequisites missing locally — without copying credentials and without
treating the tools one session happens to expose as project intent.

The library ships this document, the normative JSON Schema at
[`mcp-requirements.schema.json`](mcp-requirements.schema.json), the pure
loader and validator in
[`scripts/mcp_requirements.ts`](../scripts/mcp_requirements.ts), and the
example manifests under
[`tests/fixtures/mcp-requirements/`](../tests/fixtures/mcp-requirements/) —
never consumer requirements. `scripts/validate.ts` validates a manifest at the
root of the checkout it belongs to, so it does not reach a consumer's file
from the pinned library; see [Use with configure-mcp](#use-with-configure-mcp).
An absent manifest changes nothing.

## Declaration, configuration, authentication, verified access, authorization

These are distinct states; the manifest covers only the first.

- **Declaration** — the manifest states project intent: which services
  matter, which workflows they apply to, and which project guidance governs
  them. Declaring a requirement creates or modifies nothing.
- **Configuration** — how a client reaches the service: client registration
  entries, launch commands, endpoints. Configuration stays native to the
  client and machine; the manifest references it but never contains or
  generates it.
- **Authentication** — presenting credentials. The manifest names the
  mechanism and the environment-variable names that hold credentials —
  never values, OAuth sessions or tokens.
- **Verified access** — bounded runtime evidence that a configured,
  authenticated client can actually use the service. The manifest records
  only the expected shape of that check (`verification`); the result is
  runtime evidence and is never written into the manifest.
- **Authorization** — what an agent may do. A declaration does not grant
  access and verified access does not expand authorization; mutations follow
  the user and project rules alone.

## Ownership

The file is consumer-authored and consumer-owned. Edit it by hand, or let an
agent draft an entry for owner review, then validate it. No toolkit command
writes it. Install and update runs preserve it byte-for-byte — valid,
customized or invalid; they never create, populate, repair or delete it. The
owner chooses whether to track the manifest like any other consumer file.

## Fields

- `version` — integer, currently `1`. Any other version is an actionable
  diagnostic, not a silent fallback.
- `services` — array of service requirements. Each entry:
  - `id` — stable service identity matching `^[a-z][a-z0-9-]*$`, unique
    within the manifest. It is distinct from any client registration name:
    an existing `basic_memory_nas` registration satisfies id `basic-memory`
    without being renamed.
  - `purpose` — non-empty description of what the service is for here.
  - `required` — boolean. An unavailable required service blocks only the
    workflows it applies to; an unavailable optional service never blocks.
  - `workflows` — non-empty array of workflow names the requirement applies
    to; `["*"]` means project-wide applicability.
  - `guidance` — non-empty array of repo-relative paths to existing project
    documentation covering usage and account or project constraints.
    References, not copies: every path must resolve inside the consumer
    checkout, and unresolved references are diagnostics. The library fixture
    [`tests/fixtures/mcp-requirements/basic-memory.json`](../tests/fixtures/mcp-requirements/basic-memory.json)
    uses library-repo paths such as `docs/memory/configuration.md`; a
    consumer's `.agents/mcp-requirements.json` must list paths that resolve
    inside the consumer checkout (for example `AGENTS.md`,
    `.agents/skills/setup-basic-memory/references/client-connection.md`, or
    `.agent-workflows/docs/memory/configuration.md`).
  - `connection` — optional portable connection description, an object with
    `type` `"remote"` or `"stdio"`.
    - `remote`: exactly one of `url` (a bare https endpoint — dot-separated
      ASCII hostname whose labels are letters, digits, hyphens and
      underscores, each starting and ending alphanumeric, with an optional
      numeric port — explicitly empty allowed — and an optional path; no
      userinfo, query string or fragment. Bracketed, internationalized or
      parameterized endpoints belong to machine-local details; the
      hostname grammar is enforced identically by the schema pattern and
      the Python validator) or
      `local_config_ref` (a free-form, machine-independent pointer to
      separately configured machine-local details — never an absolute or
      machine-specific path, and not validated as a repo path). Optional
      `auth`: `{"mechanism": "oauth"}` for an interactive flow, or
      `{"mechanism": "api-key", "credential_ref": "ENV_VAR_NAME"}` naming
      the credential's environment variable.
    - `stdio`: `command_ref` matching `^[A-Za-z][A-Za-z0-9_.-]*$` — the name
      of an environment variable or machine-local setting that holds the
      executable command, never the command, its path or a command line —
      plus optional `local_config_ref` for separately configured details.
  - `credential_refs` — optional array of environment-variable names
    matching `^[A-Z][A-Z0-9_]*$` the service needs beyond any auth
    `credential_ref`. Names only, never values.
  - `verification` — `{"description": "...", "read_only": true}`. The
    bounded read-only check that would verify access; `read_only` must be
    literally true.

`additionalProperties` is `false` at every level: no value-bearing field —
credential value, executable path, OAuth state, observed status — can hide
in a committed manifest, and reference fields are constrained to
machine-independent shapes (bare https endpoints, name-like references).
Structural validation cannot prove arbitrary secrets absent from free-form
prose such as `purpose`, `verification.description` or a descriptive
`local_config_ref`; that remains an authoring and review responsibility.

## Machine-local details

`local_config_ref` and `command_ref` are pointers to details that stay on the
machine: an endpoint, a credential variable name or a launch setting. The
toolkit does not resolve them and keeps no readiness state; whoever registers
the service asks the owner for the values. One unchanged manifest therefore
works on machines whose local paths, credential names and endpoints differ.

## Use with configure-mcp

The [`configure-mcp`](../.agents/skills/configure-mcp/SKILL.md) skill is how
an agent acts on the declaration. T3 Code owns registration and
authentication: the skill reads this file, compares it with the servers
registered in T3, and after explicit owner confirmation registers the
approved entries through T3's own tools. Outside T3 it follows the client's
own CLI. Existing registrations stay usable under their own names, and
registered, signed in and verified remain separate states.

Observed on T3 `0.1.17`: with a project selected, Settings lists that
project's own servers under "This project's servers", and an OAuth server
registered there offers `Sign in`. After sign-in, a fresh T3 worktree with no
`.mcp.json`, `.codex/config.toml` or `.agents/mcp_config.json` exposed the
server's tools once, under a single prefix, and a read-only call succeeded
(Claude Code `2.1.353`). Project scope is therefore the default for OAuth
servers too.

Observed on T3 `0.1.16`: a project-scoped entry (`projectId` set) works for
a non-OAuth server such as Basic Memory, although T3's Settings UI does not
list it. An OAuth server shows no `Sign in` at project scope; registered at
all-projects scope (no `projectId`, after explicit owner confirmation and a
scope warning) it offers sign-in both in Settings and in chat.

From a consumer root with the default submodule path, validate the file with:

```bash
node --input-type=module -e "import { load } from './.agent-workflows/scripts/mcp_requirements.ts'; try { load('.agents/mcp-requirements.json') } catch (e) { console.error(e.message); process.exit(1) }"
```

Silence and exit 0 mean it is valid. Otherwise it exits non-zero and lists
the problems without printing a rejected URL, credential reference or
machine-local pointer. The `try`/`catch` keeps an uncaught stack trace, with
the library's absolute path, out of the output.

## Precedence and conflicts

Order of interpretation when sources disagree:

1. The declaration states project intent — it never rewrites itself from
   runtime observations.
2. Native client configuration may satisfy the declaration under any
   registration name; declaring a requirement does not transfer ownership
   of that configuration.
3. Machine-local profiles and settings supply the connection details the
   manifest points at.
4. Runtime evidence — the tools a session happens to expose — is evidence,
   never intent.

When these conflict — for example a registration for the service pointing
at a different endpoint than the declared `url`, or a required service
resolvable on one machine and not another — the conflict is reported with
its evidence. Nothing is silently chosen, renamed or migrated.

## Boundary: Basic Memory

A Basic Memory requirement references the existing contract rather than
copying it: `guidance` lists repo-relative paths that resolve inside the
consumer checkout — such as `AGENTS.md`,
[`.agents/skills/setup-basic-memory/references/client-connection.md`](../.agents/skills/setup-basic-memory/references/client-connection.md),
or `.agent-workflows/docs/memory/configuration.md` (whereas the library
fixture [`basic-memory.json`](../tests/fixtures/mcp-requirements/basic-memory.json)
uses the library-repo path `docs/memory/configuration.md`) — and the
`connection` uses `local_config_ref` to point at the machine-local setting
that holds the endpoint and bearer-token env-var name. Basic Memory is
registered through the same T3-first
[`configure-mcp`](../.agents/skills/configure-mcp/SKILL.md) flow as every other
service. The reference is not copied into the manifest and no universal
connection store is created.
General services follow the same reference-only pattern through their own
consumer documentation, per the
[integration reference guide](integrations.md).

## Diagnostics

Validation reports every violation with its location and the fix:
unsupported `version`, duplicate `id`, invalid declarations (wrong types,
failed patterns, unexpected fields), unresolved `guidance` references, a
`read_only` that is not literally `true`, and reference fields carrying
absolute paths, command lines or parameterized URLs. Examples:
[`public-remote.json`](../tests/fixtures/mcp-requirements/public-remote.json),
[`authenticated-remote.json`](../tests/fixtures/mcp-requirements/authenticated-remote.json)
and
[`local-stdio.json`](../tests/fixtures/mcp-requirements/local-stdio.json)
cover a public remote MCP, authenticated remote MCPs and a local stdio
server.
