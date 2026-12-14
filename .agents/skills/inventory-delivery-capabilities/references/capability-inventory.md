# Capability inventory details

Supports [`inventory-delivery-capabilities`](../SKILL.md), which says when each
part applies.

## Model-listing commands

| Harness ID | Command | Confirmed by |
| --- | --- | --- |
| `antigravity` | `agy models` | [The Antigravity guide](../../../../docs/antigravity.md) records the command, but only a run that answered "Please sign in". Never complete that sign-in. |
| `codex` | `codex debug models` | `codex debug --help`: "Render the raw model catalog as JSON". An entry may not be offered to this account. |
| `devin` | `devin models list --format json --process-model in-process` | `devin models list --help`. Without `--process-model in-process` it may start a background process. |
| `grok` | `grok models` | `grok --help`. |
| `opencode` | `opencode models --standalone` | `opencode models --help`. Without `--standalone` it may use a background service. |

No listing command is confirmed for `claude`, `cursor`, `jetbrains` or `zed`.

For a harness without a command here, or a version that rejects it, read that
CLI's `--help`. Run a command only if the help text explicitly describes a
non-interactive model listing. Otherwise report the list as not checked.

## T3 model searches

1. Call `orchestrator_capabilities` unfiltered. For each provider instance the
   visible total is the number of models shown plus `omittedModels` (zero when
   absent). Models the user has hidden are in neither number.
2. For each provider with omitted models, search each model family and each
   namespace (with its trailing `/`) seen so far, plus each configured or
   requested model ID. Do not invent IDs, and do not search the provider's own
   name: it returns the same short list.
3. Collect the results in one list per provider instance, keyed by exact model
   ID. A search covers every provider, and its `omittedModels` counts only the
   matches for that search, so never add counts together.
4. If a search still omits models, add a second term to narrow it.
5. Stop when the list reaches the visible total, or when every family and
   namespace seen has been searched once and narrowed once. In the second case
   report the provider as partial, with the visible total minus the models
   found.
