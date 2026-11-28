# Revision discipline for value defects (this revision round)

The mechanical counters tell you *whether a rule ran*, never *whether it did anything*. Before
you revise, apply these three checks to the incoming evidence; they are the failure modes that
survive many rounds because they look healthy in the hit heatmap.

## 1. Fallback / declareEnd positions are coverage holes, not a strategy

A position whose chosen action is the fallback (`<fallback>` in the decision-point digest,
`fallbackPolicy = "conservative"`) is a position with no rule. Ending the round there can be
right — no legal action, grabbing the first move, or keeping cards for a setup — but the
default is not. For each fallback cluster in the evidence:

- read the position digest and decide whether ending the round was actually correct;
- if it was not, **add or loosen a rule that covers that position**, with the tactical reason
  in the rule's `reason` (the condition must state why acting is right there — never a blind
  catch-all that fires in every quiet position);
- if it was correct, say so in the verdict and leave it.

Report the declareEnd share as a diagnostic, not as a target: a revision that lowers the
fallback rate by adding rules that do nothing is a regression, not progress.

## 2. A rule that fires repeatedly must be checked for a no-op second firing

Read the per-rule hit counts together with the decision digest. For any rule that fires 3+ times
in one round, or that fires in most rounds of a game, ask: **did the 2nd and later firing change
the board?** If the action re-attaches a status that was already attached, re-places a summon or
support that is already there, re-equips the same item, or spends a die for zero damage and zero
energy, the rule needs an observable idempotence gate
(`self.active.hasStatus.<defId> == false`, `self.summons.has.<defId> == false`,
`self.supports.has.<defId> == false`, `self.active.equipped.<tag> == false`,
`self.active.satied == false`).

Note the engine's action-history fields (`actionsTakenThisTurn`, `self.skillUsedThisTurn.*`,
`self.cardPlayedThisTurn.*`, `self.lastActionCase`, `plan.turnFlag.*`) **reset whenever the turn
returns to us**, so they cannot express "once per round". Do not write or trust such gates; use
observable board state instead.

## 3. Spend the revision budget on decisions, not on form

Rank candidate revisions by their effect on decisions, then spend the budget in this order:

1. positions that ended the round while a legal action existed;
2. rules whose action is a no-op on repeat (see 2), or whose `then` cannot select what the
   position needed (`prefer_reaction` is only an exact-tie preference; the engine picks the
   largest damage preview, so a preference for "cheaper"/"element-first" must be written as a
   separate rule with a discriminating `when`);
3. shadowed rules: a rule with a smaller priority number that pre-empts the rule that should
   have acted. Move the specific/payoff rule ahead of the generic one instead of adding another
   generic rule;
4. `when` conditions that are too narrow to ever be true in the evidence (check the failure
   field first, then loosen exactly that field).

Adding rules is the last resort: every added rule costs a priority slot and pushes the rest of
the chain down. Prefer revising an existing `when` over adding a sibling, and never re-add an
availability gate (`hand.hasCard.X == true`, `self.active.defId == X`) that the engine's
candidate filter already applies.
