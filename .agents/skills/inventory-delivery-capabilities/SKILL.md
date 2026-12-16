---
name: inventory-delivery-capabilities
description: List the providers, launchable models, and supported options visible to the current harness session. Use when comparing available delivery models or preparing to edit delivery profiles; read-only and does not change subscriptions or files.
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

## Present the inventory

Use two sections:

1. **Session-launchable providers** — a table per provider with the exact
   provider ID, exact model IDs, child-task availability, and supported option
   names and values. An instance with a disabling constraint is not launchable,
   even when it lists models: put it in section 2 as "listed but disabled".
   Child-task availability matters for the optional `orchestrator` role, since
   `deliver-milestone` launches per-issue coordinators with it; mark choices
   the harness cannot delegate to as unusable for that role.
2. **Not checked or partial** — disabled instances, and for each provider the
   number of omitted models still not covered. State that harness CLIs on this
   machine and their model lists are not inventoried.

A session list does not establish billing, entitlements outside that client or
future availability.

When useful, give copy-ready JSON fragments for launchable choices: valid JSON,
no comments, guessed values or catalog dumps. The owner decides what to keep.
The owner may run this skill again after changing subscriptions, connecting a
harness, or when new models become available.
