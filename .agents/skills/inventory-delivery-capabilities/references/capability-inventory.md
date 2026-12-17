# Capability inventory details

Supports [`inventory-delivery-capabilities`](../SKILL.md), which says when it
applies.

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
