---
name: configure-mcp
description: Check this project's MCP requirements, offer known services only through explicit no-preselection owner choice, and align selected services with Claude, Codex, OpenCode and Antigravity on this machine; check-only by default, edits only after explicit owner confirmation of a redacted plan.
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
`command_ref` details. `check` runs the same read-only registration discovery
itself unless `--no-inventory` is passed; `--inventory` supplies a captured
redacted report instead. All contain names and pointers only — never values.
Without a mapping, matching registrations surface as unconfirmed candidates.
When `--machine` is absent, `check` uses the inventory's embedded generated
machine descriptor.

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
- `undeclared` — a checkout-affecting registration (project configuration or
  Claude checkout-local configuration) has no confirmed mapping to any manifest
  service. Broad user-scope registrations are personal machine state and are
  never reported as `undeclared`.

## Missing manifest adoption

An absent manifest still means the project declares no MCP requirements; never
invent intent from tools exposed by the current session. Separately, the owner
may choose to adopt existing checkout-affecting registrations into a new
manifest. This is the only flow in which the helper may create
`.agents/mcp-requirements.json`; install and update never create or populate it.

Use the inventory-backed `check` candidates, not session tool visibility. Ask
the owner through the harness question UI with a multi-select question for the
entries to adopt; nothing is preselected. For every entry not adopted, ask
whether it should be `ignore` or `personal` — or left undecided. `ignore`
suppresses future proposals. `personal` records the choice for the later
personal-services implementation; it does not write that section now. Record
the result as versioned decision input:

```json
{
  "version": 1,
  "adopt": [
    {
      "key": "claude/example",
      "purpose": "Why this project uses the service.",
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

Only `key` is required for an adopted entry; the conservative defaults are
shown in the diff. Never mark an entry adopted merely because its name or
redacted endpoint seems similar to a declaration. Unknown or unsupported
inventory shapes stay pending.

Before confirmation, run the preview and show the owner the exact
`manifest.json_diff` and `selections.json_diff` values:

```bash
node bin/agent-workflows.ts mcp_configure adopt-manifest --root . \
  --inventory <(node bin/agent-workflows.ts mcp_configure discover --root . --format json) \
  --decisions DECISIONS_JSON
```

That command writes nothing. Only after explicit owner confirmation of those
exact diffs rerun it with `--confirm --preview-digest DIGEST`, using the
`preview_digest` from the reviewed output. If the preview changed, show the
new diff and obtain confirmation again. Confirmed entries alone are written to
the missing manifest; declined entries update the machine-local selections file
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

## Known service catalog offers

The library catalog in [docs/mcp-catalog.md](../../../docs/mcp-catalog.md)
lists known services that may be offered explicitly. It is independent of the
missing-manifest adoption flow: adoption adopts registrations already present
in checkout configuration, while the catalog offers vendor-evidence-backed
service recipes. Install and update never use the catalog.

Read the offer report first; it writes nothing:

```bash
node bin/agent-workflows.ts mcp_configure catalog --root . \
  [--machine-selections FILE]
```

Offer only recipes with `offerable: true`. Suppression reasons are authoritative:
a recipe represented in the project manifest or machine-local personal
selections, conflicting with the same id in the other layer, or declined in the
machine-local catalog selections is not offered again. Report missing host
applications with the recipe's vendor `install_url`; never install or launch the
application yourself.

Ask the owner through the harness question UI with a multi-select question for
the recipes to activate; nothing is preselected. Do not infer selection from
session tools, installed applications or detection state. For each explicitly
selected recipe, the target clients must also be explicit; when the report has
`alternate_activations`, the activation variant must also be explicit rather
than inferred. Ready client entries may be selected; pending client entries stay pending unless the owner supplies
the vendor-verified value allowed by the documented argument template. Recipes
not chosen may be recorded as declined only when the owner explicitly chooses
that machine-wide suppression.

Record the answer as decision input:

```json
{
  "version": 1,
  "accept": [
    {
      "id": "polypane",
      "clients": ["claude", "codex"],
      "executable": "/machine/path/to/polypane",
      "client_args": { "codex": ["--client=<vendor-verified-id>"] }
    },
    {
      "id": "paper",
      "variant": "remote",
      "clients": ["t3"]
    }
  ],
  "decline": [{ "id": "basic-memory" }]
}
```

`variant` is omitted for the default activation or set explicitly to a key
from `alternate_activations` — for Paper, `remote` is the hosted OAuth choice
rather than the default local Desktop stdio bridge. `executable` is only for a
selected stdio activation whose CLI was not detected; `client_args` is
personal-layer only. Angle-bracket values in examples are metasyntax and
must be replaced; unresolved placeholders refuse. Never guess a pending
Polypane client id, a Paper generated client entry, or the machine-specific
Paper CLI path. Unknown or suppressed recipes or variants, unsupported clients
and malformed overrides refuse.

Preview the exact activation diff before any write:

```bash
node bin/agent-workflows.ts mcp_configure activate-catalog --root . \
  --decisions DECISIONS_JSON [--selections-file FILE]
```

Show the owner the exact `manifest.json_diff` and `selections.json_diff`. That
command writes nothing. Only after explicit owner confirmation of those exact
diffs rerun it with `--confirm --preview-digest DIGEST` from the reviewed
output; a changed preview requires review again.

Catalog activation only records the reviewed service choice: a project recipe
creates or amends `.agents/mcp-requirements.json`, a personal recipe updates the
machine-local selections file, and a decline updates only that file's schema-v3
`catalog` section. If any explicitly selected client is pending, no partial
personal selection is written and the recipe remains offerable. Native client
configuration is not written by activation. Continue through the normal
selection/mapping, redacted `plan`, owner review and confirmed `apply` sequence
below. The deferred T3 target is persisted and reported but no T3 project
settings are written.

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
   --mapping FILE [--machine FILE] [--selections FILE] --out PLAN`.
   It contains translated entries, approval additions, destination digests
   and conflicts — names and pointers only.
5. The owner reviews the plan: sets `"confirmed": true` and records a
   `resolution` (`keep`, `reenable`, `replace` or `add`) on every
   `conflict-needs-resolution` action.
6. Apply: `node bin/agent-workflows.ts mcp_configure apply --plan PLAN --confirm`.
   `--confirm` is the recorded explicit go-ahead after owner review. The
   helper re-reads every destination and refuses the whole plan — zero
   writes — on a stale digest, a missing confirmation, an unresolved
   conflict or a malformed plan. A successful apply refreshes the plan
   file's digests and applied markers, so re-running it is a verified
   no-op.

## Authorization

- Prior alignment, earlier runs, tracking state and installed files are
  never authorization. The confirmed plan alone authorizes the bounded client
  configuration edits it describes. Manifest adoption writes only the entries
  and machine-local declined choices shown in the separately confirmed exact
  JSON diffs; nothing else writes.
- Never copy credential or environment values, tokens or session state —
  entries reference credential names only, in each client's native syntax.
- Introduce no broad grants: approvals stay scoped to the selected
  registrations (`mcp__<name>`); the helper reports but never creates an
  `enableAllProjectMcpServers` grant, and explicit disables need a recorded
  resolution.
- Codex trust stays a separately reported prerequisite; global trust
  settings are not edited. Home-folder client configuration is out of
  scope.

## Reporting

- Authentication state is unverified unless the owner separately requests a
  live check; report that check separately with its own evidence. A
  registration is not proof of an authenticated session, and login success
  is distinct from read access to the intended account or project.
- Distinguish prerequisites (missing executable, absent environment
  variable, Codex project trust) from authentication guidance (log in,
  complete the interactive OAuth flow — never copy tokens).
- An optional service's failure leaves unrelated work usable; report it
  without blocking.
- An absent manifest means the project declares no MCP requirements:
  report exactly that and never invent requirements. Any creation is limited
  to the separately confirmed missing-manifest adoption flow above.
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
