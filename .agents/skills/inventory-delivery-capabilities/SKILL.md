---
name: inventory-delivery-capabilities
description: List the providers, launchable models, and supported options visible to the current harness session, plus read-only model lists from harness CLIs installed on this machine. Use when comparing available delivery models or preparing to edit delivery profiles; read-only and does not change subscriptions or files.
---

# Inventory delivery capabilities

Produce a current, read-only inventory the owner can use to compare delivery
models or edit `.agents/delivery-profiles.json`. Do not edit that file or any
other, do not change subscriptions, credentials or provider settings, and do
not ask the owner to choose roles as part of this task.

The session's own capability surfaces are the only source of truth for what
can be launched. An installed CLI is never a launchable provider. Never infer
models or options from an executable, repository examples, or another harness.

## Read the session's capability surfaces

Use each surface available in the current client, with its own provider IDs,
launchable model IDs and option vocabulary, untranslated:

- T3 Code: call `orchestrator_capabilities` unfiltered, then follow
  [the T3 search procedure](references/capability-inventory.md#t3-model-searches),
  because T3 shortens long model lists.
- OpenCode-native sessions: use the structured model listing available to the
  session.
- Other harnesses: use the structured capability or model listing the session
  exposes, when there is one.

Name every surface checked. If there is none, say that launchable models could
not be verified.

When `.agents/delivery-profiles.json` exists, read it and check each model it
names. Report a configured or requested model that is absent from the lists as
**"not listed: may be hidden, omitted or withdrawn"**. Say "withdrawn" only
with evidence from the provider, such as its documentation or an error that
names the withdrawal. If its provider is not listed or is disabled, report that
instead. Do not substitute a nearby model.

## Read the machine-local harness report

From a consumer checkout, adjusting the library path if it is pinned
elsewhere:

```bash
node .agent-workflows/bin/agent-workflows.ts mcp_configure harnesses --root . --format json
```

From a library checkout:

```bash
node bin/agent-workflows.ts mcp_configure harnesses --root . --format json
```

Check `kind: "harness-detection"` and `version: 1`; the fields are described in
[harness detection](../../../docs/harness-detection.md). If the command is
missing from an older pin, fails, or prints another shape, say that the
machine-local part is unavailable and continue with the rest. Do not probe
paths to replace it.

Read each harness's `presence`:

- `detected` with an executable probe `found: true`: the CLI is installed here.
  Run only a listing command that
  [the command map](references/capability-inventory.md#model-listing-commands)
  allows.
- `detected` without an executable: run nothing and do not search for one. The
  report lists every probed location, so count only entries with
  `exists: true`, and for Devin ignore files owned by another harness. With
  such a `config_locations.user` entry, say "configuration found on this
  machine, CLI not found on `PATH`". With only `config_locations.project`
  entries, say "project configuration only; not evidence that the harness is
  installed here".
- `absent`: run nothing.
- `unknown-inspection`: this is not installation evidence. Run nothing and
  report it as not checked.

Never run a command that signs in, starts a session, sends a prompt or changes
settings. If a listing fails or asks for sign-in, record it as not checked and
continue.

## Present the inventory

Use three sections:

1. **Session-launchable providers** — a table per provider with the exact
   provider ID, exact model IDs, child-task availability, and supported option
   names and values. An instance with a disabling constraint is not launchable,
   even when it lists models: put it in section 3 as "listed but disabled".
   Child-task availability matters for the optional `orchestrator` role, since
   `deliver-milestone` launches per-issue coordinators with it; mark choices
   the harness cannot delegate to as unusable for that role.
2. **Found on this machine** — the report command, the project root and the
   platform it inspected, and a statement that it describes **this machine
   only**, even when the session can launch work elsewhere. Then each detected
   harness with its evidence from the section above, the listing command used
   and the models it returned. Only when its CLI was found and no session
   surface names it, say **"installed here, not visible to this session"**. If
   the session has no capability surface, say that visibility could not be
   checked. One matching ID, driver or display name is enough; say visibility
   is unresolved only when they name different harnesses.
3. **Not checked or partial** — an unavailable report, `unknown-inspection`
   entries, harnesses with no confirmed listing command, failed listings,
   disabled instances, and for each provider the number of omitted models still
   not covered.

A session list does not establish billing, entitlements outside that client or
future availability. A CLI's list describes that CLI's own account; it does not
mean this session can launch those models.

When useful, give copy-ready JSON fragments for launchable choices: valid JSON,
no comments, guessed values or catalog dumps. The owner decides what to keep.
The owner may run this skill again after changing subscriptions, connecting a
harness, or when new models become available.
