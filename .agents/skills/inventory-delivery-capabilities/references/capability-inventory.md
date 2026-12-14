# Capability inventory details

This reference supports `inventory-delivery-capabilities`. It is read-only
guidance: none of these commands may sign in, start a session, send a prompt,
or change configuration.

## Machine-local listing map

Run a listing command only when the version-1 harness report marks that
harness `presence: "detected"` and its executable probe reports `found: true`
with a command. `unknown-inspection` is not installed evidence, and `absent`
does not permit a command. Detection from configuration evidence alone means
the harness is installed here but its CLI was not found on the reported
`PATH`; report the model list as not checked rather than searching elsewhere.
The command output describes what that installed CLI can see for its own
account or configuration; it does not make any model launchable by the
current session.

| Harness report id | Read-only listing command | Use and limits |
| --- | --- | --- |
| `antigravity` | `agy models` | Repository documentation records this standalone model command. If it reports that sign-in is required, record the listing as unverified; do not start or complete sign-in. |
| `devin` | `devin models list --format json` | Devin CLI documentation describes `devin models list --format json` as the machine-readable model list; `devin models` is the human-readable equivalent. |
| `opencode` | `opencode models` | The OpenCode CLI help describes this as listing all available models. |
| `grok` | `grok models` | The Grok CLI help describes this as listing available models and exiting. |

No read-only model-listing command is confirmed here for `claude`, `codex`,
`cursor`, `jetbrains`, or `zed`. Do not substitute interactive pickers,
session-starting commands, prompt-bearing commands, or configuration commands.
When a harness or version is not covered by the map, inspect only its `--help`
text for an explicit non-interactive listing command. If none is explicit,
report the machine-local model list as not checked.

Capture the command, exit status, and whether the output was usable. Do not
print credential material. A sign-in requirement, network failure, or
insufficient account permission means the listing could not be checked; it
does not mean the harness or its models are absent.

## T3 short catalog searches

In T3 Code, the unfiltered `orchestrator_capabilities` reply is a short list.
A provider can include `omittedModels`, the number of matching visible models
not shown in that reply. Replies have been observed to show at most eight
models per provider, so eight shown models is a warning sign, but
`omittedModels` is authoritative.

Use this procedure per provider. T3 searches are global text queries, so
evaluate each reply by provider instance rather than assuming other providers
were filtered out:

1. Union all model records by exact provider instance and model ID, preserving
   each reply's option vocabulary.
2. `omittedModels` is scoped to one reply; never add counts across different
   searches. From the unfiltered reply, calculate the provider's reported
   visible total as `models.length + omittedModels` when `omittedModels` is
   present; otherwise the total is `models.length`. This total counts only
   catalog entries T3 discloses in these replies. User-hidden models can be
   absent without appearing in either number.
3. When `omittedModels` is greater than zero, make targeted searches and add
   every newly returned model to the union. Useful queries include visible
   model-family prefixes, namespaces before `/` in model IDs, and exact
   configured or requested model IDs. Do not invent unobserved model IDs.
4. A search was cut off when its reply still reports `omittedModels` greater
   than zero for that provider. Make narrower searches for the visible
   families and exact configured or requested IDs. Eight shown models is only
   a warning sign; the count field decides.
5. Stop when the union reaches the provider's reported visible total, or
   when additional targeted searches stop returning new model IDs. In the
   latter case report the inventory as partial and give the remaining count
   for that provider: reported visible total minus unioned model count, never
   below zero.
6. Do not keep repeating the same broad search once it returns no new IDs;
   that does not improve coverage.

Hidden models are different from omitted models: a user preference can hide a
model so it does not appear even though it still exists. Therefore absence
after these searches is never proof of withdrawal. Report a configured or
requested model that remains absent exactly as
**"not listed: may be hidden, omitted or withdrawn"**. Use "withdrawn" only
with evidence from the provider, such as provider documentation or an
explicit provider error that names withdrawal.

## Visibility comparison

Harness report IDs and T3 provider instance IDs are different namespaces.
Compare them only through explicit identity evidence in the surfaces checked,
such as an exact harness ID match or a provider instance/driver/display name
that plainly names that harness. Record the evidence used. When no surface
names the harness, report
**"installed here, not visible to this session in the surfaces checked"**.
When the evidence is ambiguous, report visibility as unresolved. Neither
state makes the harness launchable.
