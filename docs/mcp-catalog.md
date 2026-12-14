# Known MCP service catalog

`docs/mcp-catalog.json` is the library-shipped catalog of MCP services that
`configure-mcp` may offer explicitly. The normative schema is
[`mcp-catalog.schema.json`](mcp-catalog.schema.json);
[`scripts/mcp_catalog.ts`](../scripts/mcp_catalog.ts) validates the same shape
at runtime, and `scripts/validate.ts` validates the shipped catalog.

The catalog is data, not machine state. A recipe may contain identities,
purpose text, vendor documentation links, portable connection templates,
per-client argument state, executable names and vendor-documented default
install locations. It must not contain an owner- or machine-specific resolved
path, credential or OAuth value, consumer identity, or observed authentication
state. Per-client entries are either:

- `ready` — the ordered additional arguments are vendor-evidence-backed; or
- `pending` — the exact client argument or generated configuration snippet is
  not verified. Pending entries carry the reason and, when known, an argument
  template such as `--client=<id>`. The missing value is never guessed.

A personal recipe may also carry `alternate_activations`: named connection
choices that share the service identity and layer but have their own connection,
client readiness and detection hints. Paper uses this for its local Desktop
stdio bridge (the default) and hosted Remote MCP endpoint (`remote`). A variant
is an explicit owner choice, never inferred from detection or the current
session.

## Shipped recipes and known gaps

| Recipe | Layer | Connection | Verified state | Pending gaps |
| --- | --- | --- | --- | --- |
| `basic-memory` | project | remote `local_config_ref` pointing at `$XDG_CONFIG_HOME/agent-workflows/memory-connection.toml` | Checkout clients need no recipe-specific launch arguments. | Activation declares the project requirement only. Profile routing, project identity, schema and upstream skill setup remain owned by `setup-basic-memory`. |
| `polypane` | personal | stdio `<executable> --mcp` plus per-client arguments | Claude Code uses `--client=claude-code` from issue-supplied vendor-dialog evidence. Linux `/opt/Polypane/polypane` and the documented macOS/Windows install locations are detection hints. | Codex, OpenCode and Antigravity client IDs are pending because the public documentation does not expose those exact `--client` values. An owner-supplied value must match `--client=<id>`; it is not inferred. |
| `paper` | personal | default stdio `<paper-cli> mcp`; alternate activation `remote` uses OAuth `https://mcp.paper.design` | Codex, OpenCode and Antigravity have vendor-documented stdio shapes with no extra per-client arguments. For the remote activation, the `t3` machine-local target is ready. | Paper Desktop installs the CLI at a machine-specific path and the documentation tells the owner to copy that path, so detection cannot assume a fixed location. Claude stdio remains pending because Paper documents a one-click plugin/extension rather than the raw generated checkout entry. Checkout-client remote snippets are pending and are not guessed. Catalog activation persists the remote selection in the machine-local file. Reviewed T3 actions use the agent-led workflow. |

Vendor install and guidance links are reported for owner action. They are never
followed as installation instructions by the helper.

## Read-only offer report

Commands use the default consumer dispatcher path; see [dispatcher
paths](../README.md#dispatcher-paths) for the library checkout or a custom
submodule path.

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure catalog --root . \
  [--machine-selections FILE]
```

The report writes nothing. It validates the shipped catalog, checks executable
names and vendor-documented install paths as filesystem metadata, and marks each
recipe `offerable` or explains suppression. A recipe is not offerable when it is
already represented by the project manifest or machine-local personal
selections, when the same id exists in the other layer, or when the machine-local
catalog selections record it as declined. Missing host applications are reported
as `missing` with their vendor install link; installing the application is a
separate owner action and is never performed here.

The report does not launch an application, open a socket, authenticate, read a
credential value, or probe a live MCP server.

## Explicit selection and activation

The `configure-mcp` skill uses the offer report as input to the harness question
UI. The recipe multi-select has nothing preselected; recipes not explicitly
chosen are absent from the decision input. For an accepted recipe, the selected
clients must also be explicit. A decision input has this shape:

```json
{
  "version": 1,
  "accept": [
    {
      "id": "polypane",
      "clients": ["claude", "codex"],
      "executable": "/machine/path/to/polypane",
      "client_args": {
        "codex": ["--client=<vendor-verified-id>"]
      }
    },
    {
      "id": "paper",
      "variant": "remote",
      "clients": ["t3"]
    }
  ],
  "decline": [
    { "id": "basic-memory" }
  ]
}
```

`variant` is optional. Omit it for the recipe's default activation, or set it
to a key from that recipe's `alternate_activations` report object; for Paper,
`remote` selects the hosted endpoint rather than the default local stdio
bridge. `executable` is optional and only meaningful for the selected stdio
activation when detection did not find the host CLI. `client_args` is optional,
personal-layer only, and is the bounded way to supply a vendor-verified value
for a documented template. Angle-bracket values in examples are metasyntax:
replace them with the vendor-verified value; an unresolved placeholder refuses.
Unknown recipes or variants, unsupported clients, malformed overrides and
decisions for suppressed recipes refuse rather than being ignored.

Preview the exact outcome with:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure activate-catalog --root . \
  --decisions DECISIONS_JSON [--selections-file FILE]
```

Without `--confirm`, this writes nothing and prints exact JSON diffs for the
project manifest and machine-local selections plus a `preview_digest`. Only
after the owner reviews those diffs and explicitly confirms may the harness
rerun the command with `--confirm --preview-digest DIGEST` from that reviewed
output. A changed digest requires a new review.

Activation outcomes are bounded:

- A selected project recipe generates a schema-valid service declaration in
  `.agents/mcp-requirements.json`, creating the manifest when absent or amending
  an existing valid manifest. If the generated declaration cannot resolve its
  guidance reference or otherwise validate, that recipe stays pending and no
  manifest write is made for it.
- A selected personal recipe writes the machine-local personal selection only
  when every explicitly selected client is ready and any stdio executable
  resolves. Pending client evidence is all-or-nothing for that activation: no
  partial machine selection is written, so the recipe remains offerable after
  the gap is resolved.
- A declined recipe records only `{ "disposition": "declined" }` under the
  schema-v3 `catalog` section of `mcp-selections.json`.
- Native client configuration, approval entries and T3 project settings are not
  written by catalog activation. Native configuration and approvals use the
  reviewed `configure-mcp plan` / `apply` sequence. A selected T3 target uses
  `configure-mcp plan --clients t3` followed by the reviewed agent-led T3 workflow.

If the manifest write succeeds and the selections write fails, remove the
already-declared project recipe from the decisions and review a fresh preview
before retrying the remaining selections.

Install and update never read or apply the catalog. They do not install host
applications, create MCP selections, create or populate manifests from catalog
recipes, or activate MCP services.
