---
name: inventory-delivery-capabilities
description: List the providers, launchable models, and supported options visible to the current harness session, plus read-only model evidence from installed harness CLIs. Use when comparing available delivery models or preparing to edit delivery profiles; read-only and does not change subscriptions or files.
---

# Inventory delivery capabilities

Produce a current, read-only inventory for the owner when editing
`.agents/delivery-profiles.json` or comparing delivery models. Keep three
answers separate:

1. **What this session can launch** — provider instances, models, options and
   child-task availability reported by the session's own capability surfaces.
   This is the only source of truth for launchable delivery profiles.
2. **What is installed on this machine** — harness CLI evidence from the
   machine-local harness report, plus any read-only model lists those CLIs
   expose.
3. **What could not be checked** — unknown platforms, missing helpers,
   unconfirmed listing commands, failed or sign-in-bound listings, and partial
   model catalogs.

Never promote an installed CLI into a launchable provider. Never infer models
or options from an executable, repository examples, or another harness.

## Read the machine-local harness report

From a consumer checkout, run:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure harnesses --root . --format json
```

From a library checkout, run:

```bash
node bin/agent-workflows.ts mcp_configure harnesses --root . --format json
```

Adjust only the library path when the consumer uses a different pinned path.
Use the JSON document, not the summary. Before interpreting it, verify
`kind: "harness-detection"` and `version: 1`; treat any other shape as an
unusable report. State the exact command, the selected root, the report
`version`, the platform id/status, and that this part of the inventory
describes **this machine only**, even when the session can launch work on
linked environments.

If an older pin lacks the command, the helper is missing, or the command fails
before producing a usable report, say that the machine-local harness inventory
is unavailable and continue with session capability discovery. Do not probe
ad-hoc paths to replace it.

Interpret only the documented
[version-1 harness-report shape](../../../docs/harness-detection.md):

- `presence: "detected"` is installation evidence on this machine.
- `presence: "absent"` means no evidence was detected on a known platform; do
  not run that harness's listing command.
- `presence: "unknown-inspection"` means the platform could not be inspected;
  it is not installation evidence and does not permit a listing command.
- `support` and `mcp_translator` describe toolkit MCP translation support, not
  whether a harness has models.

For each `detected` harness whose executable probe has `found: true` and a
`command`, run only the explicit read-only listing command mapped in
[the capability inventory reference](references/capability-inventory.md).
When detection came only from configuration evidence, report that the harness
is installed here but its CLI executable was not found on the reported `PATH`;
do not search elsewhere or guess a path. A harness with no confirmed command
still appears as installed when detected, but its model list belongs in
"could not be checked"; neither state makes it launchable. Never run a
command that signs in, starts a session, sends a prompt, or changes settings.
If a listing command fails, asks for sign-in, or cannot be completed
read-only, record that machine-local listing as unverified and continue.

## Discover session capability surfaces

Use each capability surface available in the current client, using its own
provider IDs, launchable model IDs, child-task availability, and option
vocabulary without translation.

- T3 Code: call `orchestrator_capabilities` unfiltered first. Treat that reply
  as a short catalog page, not as proof of a complete list. Follow the search
  procedure in [the capability inventory
  reference](references/capability-inventory.md#t3-short-catalog-searches)
  until each provider's omitted visible models are covered, or report how many
  remain missing for that provider.
- OpenCode-native sessions: use the structured model listing available to the
  session.
- Other harness-native sessions: use the structured capability or model
  listing exposed inside that session when one exists. A shell CLI list is
  machine-local evidence, not session launchability, unless the session itself
  exposes it as such.

A configured or requested model that is absent from these lists is
**"not listed: may be hidden, omitted or withdrawn"**. Never call it withdrawn
on that evidence alone; use "withdrawn" only when the provider itself supplies
withdrawal evidence. Do not substitute a nearby model.

## Present the inventory

Use separate sections with these headings:

1. `Session-launchable providers` — exact provider IDs, launchable model IDs,
   child-task availability, constraints, and supported option names/values.
   Note which discovery surface supplied each group. Child-task availability
   matters for the optional `orchestrator` role: `deliver-milestone` launches
   per-issue coordinators with it, so mark choices the harness cannot delegate
   to as unusable for that role.
2. `Installed on this machine` — every harness the report marks `detected`,
   the listing command run or why none was run, and the listing result. Split
   or label entries by visibility: session-visible machine harnesses stay
   distinct from the session-launchable provider table, and when no session
   surface names the same harness say
   **"installed here, not visible to this session in the surfaces checked"**.
   If identity matching is ambiguous, say visibility is unresolved rather
   than inventing a mapping.
3. `Not checked or partial` — missing or unavailable harness reports,
   `unknown-inspection` entries, unconfirmed commands, sign-in or command
   failures, and per-provider counts of omitted models still not covered. An
   `absent` result is a completed machine-local negative check, not an
   unchecked harness and not installation evidence.

A session model list does not establish billing, subscription entitlements
outside that client, or future availability. A CLI model list does not
establish that this session can launch those models. Report the client and
machine boundaries explicitly. When useful, provide copy-ready JSON fragments
for individual session-launchable choices; keep JSON valid, with no comments,
guessed values, or catalog dumps inside the consumer's profile file. The owner
decides what to retain there.

Do not edit profile files, subscriptions, credentials, provider settings, or
harness configuration. Do not ask the owner to choose roles as part of this
read-only inventory task.

The owner may invoke this skill again after changing subscriptions, connecting
a harness, or when new models become available.
