# GamePlanV2 intent layer (mesh strategy; only when the output declares `version: "GamePlanV2"`)

This section extends the plan with an intent mesh. Every GamePlanV1 key above keeps its exact meaning; `intents` is an **additional decision surface**, not a replacement.

```
"intents": [
  {
    "id": "setup_2203",                  // ^[A-Za-z0-9_-]+$ , unique in the plan, no ':'
    "kind": "setup",                     // optional label: setup|pivot|convert|burst|survive|exit — NO execution effect
    "entry_when": [conditions...],       // omitted/[] = always true (at most ONE such intent per plan)
    "entry_priority": 1000,              // number, unique across the plan, larger = arbitrated first
    "rules": [rules...],                 // REQUIRED key (may be []): exactly the DecisionRuleV1 schema (sets/setsTurn allowed), priority unique inside the intent
    "next": [ {"condition": [conditions...], "to": "burst_2203", "priority": 100} ],
    "success_when": [conditions...],     // any-hold
    "fail_when": [conditions...],        // any-hold
    "interrupt_when": [conditions...],   // any-hold, not gated by horizon.min
    "horizon": {"min": 1, "max": 2},     // GATE semantics, see below
    "evidence": {"source": "author", "confidence": 0.7}
  }
]
```

- **Intent order has no meaning.** Everything is ordered by `entry_priority` / edge `priority` (larger first). Do not rely on the array order.
- **`rules` is a required key on every intent** (it may be an empty array). An intent whose policy lives entirely in its `next` edges or in its `script` still writes `"rules": []`; omitting the key is a hard validation error (validation does not infer it from the other keys).
- `id` charset is `^[A-Za-z0-9_-]+$`; `:` is forbidden (it separates `intent:<id>:global:<priority>` ruleRefs). Local rules are attributed to the intent as `intent:<id>:global:<priority>` in the execution log.
- `entry_when` (multi-entry activation): when no intent is active, the engine walks intents by `entry_priority` descending and enters the first whose `entry_when` is fully true (omitted/empty = always true). Entry conditions are **not re-checked** after entry; an intent is left only by an edge or a verdict. `entry_priority` must be unique across the plan.
- `next` (declared edges): after each consumed action the engine evaluates the active intent's edges by `priority` descending and takes the first whose `condition` is fully true (empty condition = always true); if none matches, the intent simply stays active. `to` must be an intent id declared in this same plan; edge `priority` must be unique within one `next` array.
- `success_when` / `fail_when` / `interrupt_when`: any-hold (any true condition triggers). Evaluation order at each decision point is: `horizon.max` cap → `interrupt_when` → `success_when` → `fail_when`. `horizon.min` gates **only** success/fail (an intent cannot report success before `min` actions were consumed); `interrupt` and the `max` cap ignore `min`. **Omitting `horizon.min` means there is no lower bound**: `success_when` / `fail_when` may fire at the first decision point after entry — write `min` only when the intent must hold for some actions first.
- `horizon` is a **gate, not a budget**: `min` is the lower bound before success/fail may fire, `max` is a hard cap that force-exits the intent once that many actions were consumed inside it. `horizon.max >= 1`, `horizon.min >= 0`, `min <= max`. An intent without `horizon` never exits by action count — it needs an edge or a verdict, otherwise it sticks forever.
- Local `rules` are prepended **as a whole** in front of the global chain while the intent is active (local-first): the intent's rule chain is tried before the phases/global rules, the fallback/opening sections are unaffected.
- **`version` is the discriminator**: `intents` is read only when the plan declares `"version": "GamePlanV2"`. A plan that declares `"version": "GamePlanV1"` and still carries an `intents` key is rejected by validation (the mesh would otherwise be silently ignored while the artifact looks like V2) — if you intentionally write a V1 plan (allowed when the injected skeleton derived no candidates), remove the `intents` key entirely. Under `"GamePlanV2"`, `intents` omitted or `[]` ⇒ execution is **step-for-step identical to GamePlanV1** (the V2 form with no mesh); emitting a non-empty key is what turns the mesh on.
- `kind` and `evidence` are pure metadata: they never enter execution or scoring. `evidence.source` is `"author"` for intents you wrote yourself and `"skeleton"` for entries taken from the injected mechanical skeleton.
- Validation is hard on: id charset/uniqueness, edge closure (`next[].to` must exist), edge `priority` uniqueness per intent, at most one always-true `entry_when`, `entry_priority` uniqueness, `horizon` bounds, and the same `then`/`when` closed sets as every other rule.
@@INTENT_SCRIPT@@
