# Rule economy (hard requirements)

Write each behavior exactly once. The engine executes this tree decision point by
decision point and the full tree is re-read on every reflective revision — every
redundant rule is paid for twice.

- **No cross-phase copies.** A rule that must hold in every phase belongs in the
  global `rules` array; phases are ONLY for behavior specific to that phase. Never
  copy the same when+then into multiple phases — at runtime only the first matching
  phase enters the chain, so the other copies are dead weight.
- **No unrolled clones.** Before writing a second rule that differs from an existing
  one only in a character defId, card defId, or a numeric threshold, ask: does the
  condition actually discriminate? Prefer ONE generalized rule:
  - drop the `self.active.defId ==` condition when the rule applies to any active
    character (the engine only matches skills/cards the active character can use);
  - use `skill_type` instead of enumerating `skill_def_id`s of the same type;
  - use `card_tag` / `require_tag` instead of one rule per card of the same class;
  - use the engine's runtime preview (`kills: true`, `damage_min`) instead of a
    static kill-line ladder over HP/summon-count/aura — the preview is exact, your
    arithmetic is not, and one rule with `kills` replaces the whole ladder.
- **No zero-information gates.** The candidate list is already filtered to valid,
  payable actions. `dice.total >= 1` is always redundant; do not stack a second dice
  gate that the first one already implies. Gate on the exact cost form
  (`dice.<element>+omni >= <cost>`) and nothing looser — but the gate's lower bound is
  the **currently effective** cost, not the printed card-face cost. When a cost-reduction
  source is live (a hand attachment 202/206, or a deduct from a support/equipment/status),
  write the lower gate as a **separate rule** whose `when` also names that source; never
  hardcode the reduced gate unconditionally. Cost increase (attachment 201) is symmetric:
  guard the rule with `hand.<cardDefId>.attached.201 == false`, or raise the gate. (206
  re-types the cost to uncolored dice, so such a rule gates on `dice.total`.)
- **No id repetition.** When `then.skill_def_id` is given, do NOT also write
  `self.active.defId ==` for the same character (the skill id already implies the
  owner). When `then.card_def_id` is given, do NOT also write `hand.hasCard.X == true`
  for that same card — but note that "an unplayable card produces no candidate anyway"
  is **false in one case**: a card rendered effectless by attachment 208 (or the
  `eventEffectless` combat status) still produces a VALID candidate, flagged
  `will_be_effectless`. The engine does not block that wasted play; the harness matcher
  skips such candidates by default, but mulligan and other decisions must still treat the
  card as real and playable.
- **Mulligan:** keep OR toss per entry, never an empty `{}` counterpart.
- **`reason`: one sentence, ≤120 characters, stating the numeric basis or the
  tactical purpose — never restating the when/then values.**
- **Removing an availability gate is required, not a regression to repair.** Deleting
  a `hand.hasCard.X == true` / `self.active.defId ==` gate raises the engine's benign
  **availability-miss** count for that rule (the candidate set already excludes
  unavailable cards and skills), and reflection receives that count as an
  informational reading, not as a defect. The dead-rule signal is **constraint-miss**
  (a same-kind candidate existed but your own target / damage_min / kills / card_tag
  filters excluded it). Never re-add an availability gate to make a count look
  smaller.
