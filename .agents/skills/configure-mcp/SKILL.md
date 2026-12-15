---
name: configure-mcp
description: Check this project's MCP requirements, add arbitrary services only through a reviewed digest-confirmed spec, and align selected services with Claude, Codex, OpenCode, Antigravity and T3 Code on this machine; check-only by default, edits only after explicit owner confirmation of a redacted plan, with T3 writes agent-led through T3 tools.
---

# Configure MCP

Check which MCP services this project declares in
`.agents/mcp-requirements.json`, how the selected clients' project
configuration covers them on this machine, and — only after explicit owner
confirmation of a reviewed plan — apply the bounded edits that align the
selected services. Covered clients: Claude (`.mcp.json` plus the
`.claude/settings.local.json` approval signals), Codex
(`.codex/config.toml`), OpenCode (`opencode.json`, `opencode.jsonc`,
`.opencode/opencode.json` and `.opencode/opencode.jsonc` for inspection),
Antigravity (`.agents/mcp_config.json`, opt-in via `--clients`), and T3 Code
(agent-led environment/project state, selected alone as `--clients t3`).
The manifest contract is documented in [MCP service requirements](../../../docs/mcp-requirements.md);
all work goes through the deterministic helper
[`scripts/mcp_configure.ts`](../../../scripts/mcp_configure.ts).
Commands use the default consumer dispatcher path; see [dispatcher
paths](../../../README.md#dispatcher-paths) for the library checkout or a
custom submodule path.

## Check only (default)

The check path is the default and writes nothing — no configuration,
installation or authentication changes, ever:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . \
  --clients claude,codex,opencode,antigravity [--mapping FILE] [--machine FILE]
```

`--mapping` is a JSON file holding the owner's confirmed
service→client→registration names (`{"service-id": {"claude": "name"}}`);
`--machine` is a JSON descriptor naming the environment variables and
executables present on this machine and the resolved `local_config_ref`/
`command_ref` details. `check` runs the same read-only registration discovery
itself unless `--no-inventory` is passed; `--inventory` supplies a captured
redacted report instead. All contain names and pointers only — never values.
Without a mapping, matching registrations surface as unconfirmed candidates.
OpenCode candidates and matches name the project file they were read from; a
same-name registration in two OpenCode project files is a conflict naming
both files even though OpenCode's own precedence would select one. When
`--machine` is absent, `check` uses the inventory's embedded generated
machine descriptor.

When no reviewed `--machine` file exists, use the read-only discovery
inventory's generated descriptor rather than writing one by hand. The full
inventory embeds it as `machine`; `--format machine` prints only that
descriptor, so Bash process substitution can feed it without creating a
file:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . \
  --clients claude,codex,opencode,antigravity [--mapping FILE] \
  --machine <(node .agent-workflows/bin/agent-workflows.ts mcp_configure discover --root . --format machine)
```

Inspect the full inventory separately when registration scope, shadowing or
parse state matters:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure discover --root . --format json
node .agent-workflows/bin/agent-workflows.ts mcp_configure discover --root . --format summary
```

Discovery and `check` are read-only and never launch clients or MCP servers.
They check referenced environment variables by name only and redact env/header
values, URL userinfo/query material and endpoint hostnames. `check` keeps safe
endpoint facts (scheme, optional port and host class) and may name a host only
when the exact URL is declared in the tracked manifest. Machine-local
`local_config_ref` details that cannot be represented as names or references
still need an owner-reviewed descriptor file.

An empty or whitespace-only Claude, OpenCode or Antigravity project file is
readable with zero registrations. `check` and `plan` name it in a diagnostic.
The exact rule is in [MCP discovery](../../../docs/mcp-discovery.md).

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
- `undeclared` — a checkout-affecting registration (project configuration or
  Claude checkout-local configuration) has no confirmed mapping to any manifest
  service. Broad user-scope registrations are personal machine state and are
  never reported as `undeclared`.

## Manifest adoption

An absent manifest still means the project declares no MCP requirements; never
invent intent from tools exposed by the current session. Separately, the owner
may choose to adopt existing checkout-affecting registrations into the project
manifest. This flow creates a missing manifest or appends services to an
existing one. Install and update preserve the manifest.

Use the inventory-backed `check` candidates, not session tool visibility. Ask
the owner through the harness question UI with a multi-select question for the
entries to adopt; nothing is preselected. For a remote entry, inspect only the
identified checkout-affecting registration's connection URL. Offer a bare HTTPS
URL for the manifest only after the owner confirms it is shareable across
machines. If it cannot be recovered, ask for a shareable URL. Leave the entry
pending if the owner skips it. Use `machine_local: true` only when explicitly
selected for an endpoint that varies by machine or should stay out of Git.
Record known authentication mechanisms as `auth` with credential references by
name. Keep discovered private values and credentials out of the preview. For every entry not adopted, ask
whether it should be `ignore` or `personal` — or left undecided. `ignore`
suppresses future proposals. `personal` records the disposition in the
machine-local selections file. Use the personal registration workflow below
to save the service configuration. Record
the result as versioned decision input:

```json
{
  "version": 1,
  "adopt": [
    {
      "key": "claude/basic-memory",
      "id": "project-memory",
      "purpose": "Why this project uses the service.",
      "url": "https://memory.example.test/mcp",
      "auth": { "mechanism": "oauth" },
      "required": false,
      "workflows": ["*"],
      "verification": "One bounded read-only check; no mutation."
    }
  ],
  "declined": [
    { "key": "codex/local-tool", "disposition": "ignore" }
  ]
}
```

`id` is optional. Omit it to use the portable derived service ID: the normalized
registration name, lowercase with separators folded to `-`, with no client
prefix, scope suffix or numeric disambiguator. The same registration name in
Claude, Codex, OpenCode and Antigravity therefore derives the same service ID.
When supplied, `id` must match `^[a-z][a-z0-9-]*$`; an invalid value is refused
before preview generation or any write. Every preview candidate carries the
effective `service_id`. The default purpose is client-free (`MCP service
registered as <name> in this project.`); override it when the project needs a
more specific declaration.

A remote entry requires `url` or explicit `machine_local: true`. The diff
shows the selected connection and conservative defaults. A machine-local remote
connection uses `<service-id>-endpoint` as its `local_config_ref`; adoption
never copies a discovery report's positional `discovered-endpoint-N` key, so the
manifest means the same thing regardless of registration order or count on a
machine. Stdio entries keep the machine-local `MCP_COMMAND_<ID>` command
reference. Report conflicting URLs for existing services and preserve their
approved entries. Never mark an entry adopted merely because its name or
redacted endpoint seems similar to a declaration. Unknown or unsupported
inventory shapes stay pending.

If two adopted registrations resolve to the same service ID — whether derived
or through explicit `id` values — all colliding entries stay pending and neither
is written. The pending reason names the owner's choices: adopt one registration
and map the other client registration to that service through `--mapping`, or
give the services distinct `id` values. Candidates the owner did not adopt are
unaffected.

Adoption recognizes services already declared under the derived ID, the raw
registration name, or the v0.4.0 form `<client>-<derived-id>` for any supported
client, so rerunning adoption does not append a duplicate and the existing entry
is preserved. It does not rewrite old manifests automatically. To correct an
entry v0.4.0 already wrote, make a reviewed consumer edit: remove the `<client>-`
prefix from `id` and update the service-ID keys in `--mapping` and in each
machine descriptor's `registrations` to match the new `id`. For a remote
machine-local entry, replace `discovered-endpoint-N` in `local_config_ref` with
`<service-id>-endpoint` and rename the matching `local_config_refs` key in each
machine's descriptor from `discovered-endpoint-N` to `<service-id>-endpoint`.
For a stdio entry, `command_ref` can stay as it is; if renamed to
`MCP_COMMAND_<ID>`, rename the matching environment variable or
machine-descriptor key (`local_config_refs` / `env`) in the same edit.
Optionally remove the client name from `purpose`.

Before confirmation, run the preview and show the owner the exact
`manifest.json_diff` and `selections.json_diff` values:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure adopt-manifest --root . \
  --inventory <(node .agent-workflows/bin/agent-workflows.ts mcp_configure discover --root . --format json) \
  --decisions DECISIONS_JSON
```

That command writes nothing. Only after explicit owner confirmation of those
exact diffs rerun it with `--confirm --preview-digest DIGEST`, using the
`preview_digest` from the reviewed output. If the preview changed, show the
new diff and obtain confirmation again. Confirmed entries alone are added to
the manifest; declined entries update the machine-local selections file
at `$XDG_CONFIG_HOME/agent-workflows/mcp-selections.json` (`~/.config/...` by
default), never a file inside the checkout. The schema and ownership contract
are in [docs/mcp-selections.md](../../../docs/mcp-selections.md). If a
consumer uses a reviewed nonstandard location, pass `--selections-file`; paths
inside the checkout are refused.

Generated guidance references use the client setup documentation shipped with
the toolkit: `.agent-workflows/docs/<client>.md` when present in a consumer,
otherwise `docs/<client>.md` in the library checkout. If neither exists, leave
that adoption pending and direct the owner to the agent-workflows issues;
do not relax the manifest schema or invent documentation.

## Add an arbitrary MCP service

`mcp_configure add` records any MCP service the owner describes, with no
shipped recipe list and no hand-edited JSON. A project-layer spec appends a
portable entry to `.agents/mcp-requirements.json`; a personal-layer spec
appends an entry to the machine-local selections file outside every
checkout. It is independent of manifest adoption: adoption adopts
registrations already present in checkout configuration, while `add`
records a service the owner names directly. Install and update never use
it.

Gather the spec through the harness question UI: the service id
(`^[a-z][a-z0-9-]*$`), layer, transport, connection, auth mechanism and
target clients are all explicit owner choices — never inferred from session
tools, detection state or installed applications. For a personal stdio
service the owner supplies the resolved executable command; for a personal
remote service the owner supplies the endpoint URL and auth mechanism.
Vendor and harness documentation stays authoritative for connection
mechanics. Record the spec as versioned JSON:

```json
{
  "version": 1,
  "id": "polypane",
  "layer": "personal",
  "purpose": "Design preview tool.",
  "connection": {
    "type": "stdio",
    "command": ["/machine/path/to/polypane", "--mcp"]
  },
  "clients": ["claude", "codex"],
  "client_args": { "codex": ["--client=<vendor-verified-id>"] }
}
```

```json
{
  "version": 1,
  "id": "docs-api",
  "layer": "project",
  "purpose": "Internal documentation search.",
  "connection": {
    "type": "remote",
    "url": "https://docs.example.test/mcp",
    "auth": { "mechanism": "oauth" }
  },
  "clients": ["claude", "codex"],
  "required": false,
  "workflows": ["*"]
}
```

The layer fixes what the connection may carry:

- **Project remote** — exactly one of `url` (a bare **public** `https://`
  endpoint; private, loopback and link-local hosts, `http://`, embedded
  credentials, query strings and fragments are refused without echoing the
  value) or `local_config_ref` (a machine-independent pointer, never a
  path). Optional `auth` — `{ "mechanism": "oauth" }` or
  `{ "mechanism": "api-key", "credential_ref": "ENV_VAR_NAME" }` — at
  `connection.auth` or the top-level `auth` field, never both.
- **Project stdio** — `command_ref` naming an environment variable or
  machine-local setting (default `MCP_COMMAND_<ID>`) plus an optional
  `local_config_ref`; a literal `command` is refused.
- **Personal remote** — a required `http://` or `https://` URL; private and
  loopback endpoints are fine because the file is machine-local. Optional
  `auth`, same rules.
- **Personal stdio** — a literal `command` argv array. The preview performs
  a read-only executable resolution check and reports `missing-executable`
  without a resolved path; installing the host application is a separate
  owner action — configure-mcp never installs applications or signs into
  OAuth flows.

`purpose` is required for project specs; optional for personal specs (it
only shapes the preview and is never written to the selections file).
`clients` is required on personal specs — either a plain list plus optional
`client_args` overrides or an object mapping each client to `{ "args": [] }`
— and optional on project specs for the emitted check/plan/apply handoff
commands and client-guide guidance fallback. Project-only fields `required`
(default `false`), `workflows` (default `["*"]`), `guidance`,
`credential_refs` and `verification` are refused on personal specs.
Explicit `guidance` paths must resolve in the checkout; when omitted the
helper resolves the first existing project document in a deterministic
priority order (`docs/integrations/<id>.md`, `docs/mcp/<id>.md`,
integration indexes, `AGENTS.md`, toolkit requirements docs, client guides,
then `README.md`) and records `guidance_source` in the preview.

Duplicate and cross-layer conflicts refuse with zero writes: an id already
in the manifest or the personal selections, or the same id in the opposite
layer, is never silently merged.

Preview the exact redacted diff before any write:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure add --root . \
  --spec SPEC_JSON [--selections-file FILE]
```

Show the owner the exact `manifest.json_diff` and `selections.json_diff`
values. That command writes nothing. Private endpoints, executable paths
and non-trivial arguments appear only as redacted placeholders; the preview
and every refusal never echo them. Only after explicit owner confirmation
of those exact diffs rerun it with `--confirm --preview-digest DIGEST` from
the reviewed output; mutating any spec value — including a redacted URL,
path or argument — invalidates the digest and requires review again, as do
concurrent manifest or selections changes.

A confirmed `add` only records the reviewed service choice. Native client
configuration follows the normal flow below: run `check` with the selected
clients, confirm the mapping, build the redacted `plan`, review and
`apply`. For a `t3` target, the choice lives in the machine-local file;
continue with `check`/`plan --clients t3` and the agent-led T3 workflow
below. The preview's `next_steps` list the exact dispatcher commands.

## Authorized setup

Setup runs only when the owner asks to align services, and proceeds as a
recorded sequence:

1. Run `check` and read the results.
2. Propose a mapping: reuse matching registrations under their existing
   names (never rename), or plan new entries for uncovered services.
3. The owner confirms the selections and mapping; record them in the JSON
   input files.
4. Build the redacted plan:
   `node .agent-workflows/bin/agent-workflows.ts mcp_configure plan --root . --clients ... \
   --mapping FILE [--machine FILE] [--selections FILE] [--external FILE] \
   --out PLAN`.
   It contains translated entries, scoped server approval additions,
   destination digests and inspection, evaluated `--external` proposals and
   conflicts — names and pointers only. Machine-local `local_config_ref` endpoints stay
   as `<local_config_ref:...>` placeholders. An owner-selected source
   registration whose endpoint is not exactly declared in the manifest, or
   whose stdio argv is not a safe executable plus simple flags, stays as a
   `<source_ref:client/registration>` placeholder with the source client
   file's digest recorded in the plan. OpenCode source references also carry
   the project file they were read from, so apply does not silently follow a
   registration that moved between OpenCode files. Hidden remote `source_ref`
   endpoints are machine-local; when the hidden URL carries userinfo, a
   query string or a fragment, the plan emits a redacted diagnostic naming
   only those URL component kinds. A stdio `command_ref` remains visible
   only for a safe bare executable plus simple flags; paths, URLs,
   whitespace-bearing tokens, bare hostnames or IP addresses, host arguments
   and other non-simple arguments stay as `<command_ref:...>` placeholders.
   Neither private value appears in plan output. OpenCode inspection reports
   `files` (per-file presence/readability/symlink/boundary state),
   `canonical_present`, `write_file`, `paste_file`, result-level
   `registration_file` and OpenCode-only `candidate_files`, and action-level
   `manual`. The manual object names `key_path` (`mcp.servers.<name>` for v2,
   or `mcp.<name>` for a v1-only target), `key_form`, `form_note`, a redacted
   whole-document `snippet`, merge `instructions`, per-placeholder
   `placeholders` and `private_value_boundary`; placeholder details say what
   the value stands for and whether the owner finds it in a machine descriptor
   key, a command reference, the source client file/registration or the
   machine-local personal selection, never the private value itself. Merge the
   snippet's entry at `key_path`; the document shape is context only and must
   not become a second top-level `mcp` key. A `command_ref` or `source_ref`
   placeholder in a command expands to the executable followed by each
   argument as separate array items. Non-private structure such as OpenCode's
   `type` and environment-variable reference forms stays visible. The
   project-file inspection order is
   `opencode.json`, `opencode.jsonc`, `.opencode/opencode.json`, then
   `.opencode/opencode.jsonc` (`opencode.json` before `opencode.jsonc`
   inside `.opencode/`); this order follows `scripts/memory_connections.ts`
   and is not confirmed against a live OpenCode client. OpenCode writes remain
   targeted at `opencode.json`: when that file already exists it stays the
   destination, and when no OpenCode project file exists the helper may create
   it. When the project instead has only alternate OpenCode files
   (`opencode.jsonc` and/or `.opencode/` files), the helper never edits them
   and never creates `opencode.json` beside them; the action is manual,
   writes nothing, and shows the exact redacted entry plus the
   highest-precedence existing file to paste it into. If the entry resolves
   to private or machine-local values inside a Git worktree, the instructions
   first require the repository `.gitignore` boundary enforced by `apply`.
   Unreadable, malformed, non-regular, symlink-looping or outside-checkout
   OpenCode files never count as absent; a symlink whose regular-file target
   stays inside the checkout is inspected like the target. An empty or
   whitespace-only OpenCode file is readable and still counts as an existing
   file when choosing between the canonical write and an alternate-file manual
   edit. For an entry in an
   alternate file, the only working plan resolution is `keep`; changing it
   requires a manual edit and a new plan because `add`, `replace` and
   `reenable` make apply refuse everything.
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
7. Apply: `node .agent-workflows/bin/agent-workflows.ts mcp_configure apply --plan PLAN --confirm \
   [--machine FILE]`. `--confirm` is the recorded explicit go-ahead after
   owner review. Supply `--machine FILE` when the plan carries
   `local_config_ref` or redacted `command_ref` placeholders. Use the
   owner-reviewed descriptor from planning because discovery-generated
   descriptors may omit these values. The helper resolves machine-local
   values only into the write payload, never back
   into the refreshed plan. For `source_ref` placeholders it re-reads the
   named registration from the source client file inside the checkout and
   resolves that placeholder only into the write payload as well. The helper
   re-reads every destination and every OpenCode project-file slot needed
   to detect a new competing file, then refuses the whole plan — zero writes — on a stale digest, a missing
   confirmation, an unresolved conflict, an unresolved or rejected external
   proposal, a malformed plan or a checkout-boundary violation. A successful
   apply refreshes the plan file's digests and applied markers, so
   re-running it is a verified no-op.

## Authorization

- Prior alignment, earlier runs, tracking state and installed files are
  never authorization. The confirmed plan alone authorizes the bounded client
  configuration edits it describes. Manifest adoption writes only the entries
  and machine-local declined choices shown in the separately confirmed exact
  JSON diffs; nothing else writes.
- Never copy credential or environment values, tokens or session state —
  entries reference credential names only, in each client's native syntax.
- Introduce no broad grants: approvals stay scoped to the selected
  registrations in `enabledMcpjsonServers`. The helper reports but never
  creates an `enableAllProjectMcpServers` grant, never adds a
  `permissions.allow` rule, and explicit disables need a recorded resolution.
  Claude can still ask before using a newly configured server's tools unless
  the owner allows them separately.
- Codex trust stays a separately reported prerequisite; global trust
  settings are not edited. Home-folder client configuration is out of
  scope.
- Writes stay inside the checkout. Use `.mcp.json` for Claude Code project
  registration; reject Claude `local`/`user` `~/.claude.json`, absolute or
  parent-escaping destinations, symlinked parent directories that escape the
  checkout, existing or dangling symlinks into `$HOME`, and symlink loops
  before any write.
- Keep private endpoints, owner-selected source endpoints/commands, private
  stdio `command_ref` commands/paths, host-like or whitespace-bearing command
  tokens and credential values out of tracked files and plan output. Inside a
  Git repository, generated files carrying machine-local `local_config_ref`
  endpoints, hidden remote `source_ref` endpoints or resolved `command_ref`
  commands must be ignored by a repository `.gitignore` (commit it so fresh
  checkouts inherit the rule); tracked, unignored,
  `.git/info/exclude`-only and global-only-excluded destinations are
  refused. Hidden stdio `source_ref` commands remain redacted in plan
  output. They warn when their destination is tracked or unignored so the
  owner reviews the hidden source before applying, and they enforce the
  same repository `.gitignore` boundary when the service is backed by
  `local_config_ref` or `command_ref`. Outside a Git repository
  (`git_status: not-git`), Git tracking and ignore checks are unavailable
  and reported as `not-git`. Preserve unrelated registrations and settings
  byte-for-byte unless the reviewed plan explicitly changes them.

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
  report exactly that and never invent requirements. Manifest changes require
  the explicit adoption or add confirmation described above.
- Fields a translation cannot carry are reported by name, not dropped or
  guessed; unsupported syntax refuses rather than rewriting.

## T3 Code target (offline planning, agent-led apply)

T3 Code MCP configuration is not file-based inside the checkout: registrations
live in T3 environment/project state and change only through the T3 tools.
The helper therefore never writes T3 configuration. It evaluates explicit
review inputs offline, and the agent performs any approved writes itself:

1. **Read (agent, live).** With the owner's request in scope, read T3 state
   through `t3_mcp_servers_read` for both environment and project scopes.
   Resolve the project from the thread's project association, or by paging
   projects when exactly one unique match exists — never guess among
   ambiguous projects. Record the capture as JSON: kind `t3-mcp-state`,
   version 1, identity (`environment_id`, `project_id`, `checkout`,
   `environment_verified: true`, `project_registered: true`), access
   evidence, and both scope server maps. Record the checkout inventory with
   `mcp_configure discover` (or an equivalent registrations-only JSON).
2. **Preflight access (agent, live).** Before any write, identify whether
   the target is local or linked. For a local environment, establish the
   local environment/project/checkout binding and caller access evidence.
   For a linked or remote environment, establish a reachable, unexpired,
   full-access link and an eligible caller. Report access state separately
   from registration state; a denied, expired or mismatched access result
   stops the flow before writes.
3. **Check/plan (helper, offline).** Run
   `node .agent-workflows/bin/agent-workflows.ts mcp_configure check --root . --clients t3 \
   --mapping FILE --machine FILE --t3-state CAPTURE --inventory INVENTORY \
   [--machine-selections FILE] [--t3-scope project|environment]` and the
   matching `plan` command. `t3` must be selected alone — never mixed with
   checkout clients — because it consumes agent-fed machine state instead of
   checkout files. Project scope is the default write scope; environment scope
   is explicit only. Validated machine-local personal selections targeting T3
   join the declared manifest services in this project-scoped flow; a same-id
   manifest service stays authoritative and the personal collision is reported.
   T3-only personal selections produce no checkout-client writes. Output is
   redacted: credential values, opaque stored values, captured endpoint hosts,
   personal endpoints and commands, private machine-local endpoints, command
   paths, host-like or whitespace-bearing command tokens and stdio argv never
   appear. The plan includes the checkout path for
   target binding and a canonical recursive object-key-normalized digest of both
   scope maps, the verified environment, registered project, checkout, write
   scope, resolution-input digests (including the machine-local selections
   document) and the ordered actions. When a checkout source is unreadable or
   unknown-inspection, the inventory diagnostic names its client and the
   already-redacted discovery path; malformed supplied inventory values fall
   back without echoing an untrusted raw path.
4. **Confirm (owner).** The owner reviews the redacted plan, sets
   `"confirmed": true` and records a resolution object whose only field is
   `"kind"` (`keep`, `reenable`, `replace` or `add`) on every conflicted
   action. Those are the only owner-editable fields: `applied` stays false,
   non-conflicted actions keep `"resolution": null`, and no other metadata
   may be added or changed. Stale inputs — a changed capture, mapping,
   machine descriptor, machine-local selections document, inventory or
   identity — prevent writes: discard and re-read.
5. **Gate and reconstruct (agent).** After approval and immediately before
   the first write, re-resolve the approved target and re-read both the
   environment and project server maps into a fresh capture. Run `t3-verify`
   with the original approved capture as `--baseline-state` and the fresh
   capture as `--observed-state`. Continue only on `resume` with
   `confirmed_prefix` exactly `0`. A `complete` verdict needs no write.
   Otherwise stop before any write. Every later resumption also requires
   fresh reads of both scopes and a new `t3-verify` verdict. Use only its
   confirmed `remaining_actions`, in order. The verdict deliberately carries
   redacted work orders, never resolved local payloads. For each remaining
   action use its service, registration, scope, `local_config_ref` and
   `command_ref` as references only. Re-read the exact owner-reviewed machine
   descriptor and machine-local selections document bound by the verification
   digests, validate the target checkout, project and environment again, and
   reconstruct the write payload privately in memory: copy the verified
   redacted entry as the structural template, keep its explicitly portable
   fields unchanged, and replace only placeholders. A local endpoint comes
   only from that descriptor's matching `local_config_refs` entry and must be
   valid http(s); command and argv come only from the matching `command_ref`
   entry. A `<personal:...>` endpoint, command or argv comes only from the
   validated personal selection for that exact service. Keep credential fields
   as environment-variable references. Never accept resolved endpoints,
   commands or argv from the plan, verdict, another client configuration or a
   pasted value, and never print or log the reconstructed payload.
6. **Apply (agent, live, ordered).** Distinguish target access before any
   write. For a local environment, validate the local environment/project/checkout
   binding and the recorded caller access evidence. For a linked or
   remote environment, first re-establish a reachable, unexpired,
   full-access link and an eligible caller; local access evidence never
   substitutes for that linked preflight, and link access never substitutes
   for project registration. Perform each confirmed remaining write through
   `t3_mcp_server_update` in order. T3 exposes no compare-and-swap write:
   digests detect drift but cannot make an update conditional, so never
   force-write over concurrent changes. After every write, re-read both
   scopes, capture the state, and run `t3-verify` again. Continue only when
   `confirmed_prefix` advanced by exactly the write just performed (or the
   verdict is `complete` after the final write); otherwise stop. Never edit
   `settings.json` directly.
7. **Recovery (helper, offline).** The `t3-verify` verdict is offline
   evidence only: `resume` with the exact remaining confirmed actions when
   the observed state matches a prefix of the confirmed writes, `complete`
   when all writes are observed, `stop-ambiguous-in-flight` when exactly one
   in-flight action is indeterminate, and `stop-fresh-plan` otherwise. An
   ambiguous prefix is not a successful write and must not be retried,
   completed or overwritten in place. A stopped or ambiguous verdict requires
   a fresh read and a fresh owner-confirmed plan.

Classification and conflict rules match the checkout clients, plus T3-specific
evidence: exact-name and Codex hyphen/underscore-alias checkout evidence is a
conflict. When a name is also in the client's project file, T3's entry answers
in Claude, Codex and Devin, but OpenCode and Antigravity show both entries and
the plain name is the project file's. See the
[tested versions, T3's copy names and untested cases](../setup-basic-memory/references/client-connection.md#same-name-registrations-in-t3-sessions).
Project-scope enabled overrides and inherited environment registrations make
exact effective equality unprovable and are never guessed. Opaque stored
credentials are never equated — exact equality must be proven field by field.
For a service with no declared credential,
a machine profile that omits `bearer_token_env` produces a remote entry
without an Authorization header. An invalid bearer reference, unresolved
credential effects and unparseable captures stay `unknown-inspection`, never
`missing`.

For migration scenarios — mixed generated/consumer-owned entries, files
becoming tracked, deselection and rollback, interrupted operations and
two-machine onboarding — follow
[docs/mcp-configure-migration.md](../../../docs/mcp-configure-migration.md).

This skill never authenticates, deploys a server, edits home-folder
configuration, performs live verification on its own initiative, or
commits. For Basic Memory's own profile-driven routing flow, use
`setup-basic-memory`; `configure-mcp` covers the general service set.
