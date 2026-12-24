# In-rule action fallback chains (`thenFallbacks`, opt-in expression surface)

A decision rule normally has a single action in `then`. The optional `thenFallbacks` key lets the **same rule** carry an ordered list of alternative actions that are tried only when the preferred action has no matching candidate at that decision point.

```json
{
  "priority": 10,
  "when": [ ... ],
  "then": { "action_case": "playCard", "card_def_id": 332004 },
  "thenFallbacks": [
    { "then": { "action_case": "elementalTuning" }, "setsTurn": ["tuned"] },
    { "then": { "action_case": "declareEnd" } }
  ],
  "sets": ["played_key_card"],
  "reason": "play the key card; if it is unavailable, tune or end"
}
```

## Semantics

- When the rule's `when` is true, the option list is `[option 0 = {then: rule.then, sets: rule.sets, setsTurn: rule.setsTurn}, ...rule.thenFallbacks]`.
- Options are matched in order against the current candidate pool. The first option with at least one matching candidate wins; within the winning option the normal production tie-break still decides the candidate.
- **Flags bind to the winning option.** Only the winning option's own `sets` / `setsTurn` are written. If a fallback option (`optionIndex >= 1`) wins, the parent rule's `sets` / `setsTurn` are **not** written. Do not rely on parent-rule flags to mark an action that a fallback selected instead.
- Each fallback option has the shape `{ "then": ActionSpecV1, "sets"?: string[], "setsTurn"?: string[], "reason"?: string }`. All validation rules for `then` (action fields, defIds, targets, score weights, discard selectors) and for `sets` / `setsTurn` apply to every option.
- `thenFallbacks` is a **non-empty array of 1 to 4 options**; unknown keys are rejected. Recommended length is **1 to 3** options; keep the chain short and clearly ordered.
- Attribution stays on the parent rule: `matchedRule` / rule key identify the rule, while trace records which option index won and why earlier options failed (tactical veto, budget gate, availability, preview filter, disabled, or constraint). If the entire chain fails, the parent rule key is recorded as a miss (unless every option was blocked by a tactical veto).

## Patch protocol

The patch ops understand `thenFallbacks` everywhere a rule action is accepted:

- `{"op":"revise","ruleRef":"global:10","thenFallbacks":[...],"reason":"..."}` replaces the whole fallback chain; `"thenFallbacks": null` clears it. Omitting the key keeps the existing chain.
- `{"op":"add","scope":"global","then":{...},"thenFallbacks":[...],"reason":"..."}` adds a rule with a chain.
- `split_rule` children may include `thenFallbacks`.
- `add_intent` accepts intents whose `rules` carry `thenFallbacks`; `revise_intent` leaves existing intent rules (including their chains) intact. `add` / `revise` targeting intent-local rules (`intent:<id>:global:<priority>`) accept the same `thenFallbacks` field as floor rules.

## When to use it

- Use `thenFallbacks` when one condition genuinely admits a meaningful ordered sequence of actions for the **same situation** (for example: preferred card, then fallback action, then end the turn).
- Prefer separate rules with distinct `when` conditions when the alternatives require different conditions or different strategic intents.
- This key is optional and not forced. Do not add fallback chains where a single action already covers the situation, and do not use them to smuggle unrelated strategies into one rule.
