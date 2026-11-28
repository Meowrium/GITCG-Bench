## 5. Rule economy is a budget, not advice

All your rules are scanned in one first-match chain, so every rule you add pushes the rest
down. Prefer one generalized rule over N per-card rules (`card_tag` / `require_tag` /
`skill_type`); never copy the same when+then into two phases; and do not re-add availability
gates (`hand.hasCard.X == true`, `self.active.defId == X`) that the engine's candidate filter
already enforces — they silently turn a live rule into a zero-hit rule. Before writing a rule
that differs from an existing one only by a defId or a number, ask whether the condition
actually discriminates; if not, generalize it.
