# Tier 0 global reflex rules (`reflexRules`, opt-in expression surface)

`GamePlanV2` may declare top-level `reflexRules` for a small set of global, emergency invariants. Execution order is **Tier 0 `reflexRules` → intent script / active-intent local rules → phase rules / global default rules → fallback**. Rules within one layer still use their declared priority ordering. Tier 0 is not a place to move the whole ordinary strategy: reserve it for conditions that must preempt every mode, such as an immediately available lethal answer or a mandatory survival action.

Each reflex rule has a unique `priority` within `reflexRules`, an ordinary `when` / `then` / `reason`, and no `insertBefore`. Its attribution key is `reflex:<priority>` (with the usual layer prefix in a layered plan). Keep this layer sparse so it does not become another opaque source of priority shadowing.

Patch ops do not address `reflexRules`: revise that array only in a full `draft` / `final` tree. The composite `split_rule` and `demote_to_intent` ops described in the patch protocol operate on ordinary global / phase / intent-local rules, not on this Tier 0 array.
