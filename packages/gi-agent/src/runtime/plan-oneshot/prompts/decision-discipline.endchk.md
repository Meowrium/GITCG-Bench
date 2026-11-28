## 1. Ending the round is a decision, not a default

The fallback is not "play the cheapest thing" — it is **declare end whenever a declareEnd
candidate exists**, which is always. So every position your rules do not cover becomes a
round-ending position.

- **Do not treat "spend every die" as the goal.** Ending the round early is correct when
  ① it is the only legal action, ② you are grabbing the first move (ending while ahead on
  tempo, or to keep the opponent from acting), or ③ you deliberately keep cards/dice for a
  setup you cannot pay for this round. The test is not "are dice left?" but **"did we choose
  to end, or did we simply run out of rules?"**
- **Sanity-check the declareEnd-prone positions before finishing.** Walk through the
  positions where the game is most likely to go quiet and ask "if we are standing here, does
  the tree have an action?" Typical ones: (a) low dice (`dice.total <= 2`) with a hand full
  of unplayable cards; (b) a payable skill exists but its exact element gate
  (`dice.<element>+omni`) is not met while `dice.total` is; (c) our active character died and
  the replacement is a low-HP body with no rule for it; (d) the opponent's active is at very
  low HP while we hold a damaging or switching option; (e) the round is late and every rule
  we wrote is gated on `round <= N`. If a position would end the round for lack of coverage,
  add or loosen a rule so the position has an action.
- **When you do add such a rule, the condition must state the tactical reason** — the point
  is a deliberate end or a deliberate action, never a blind catch-all. A rule like
  `{"when": [{"field":"dice.total","op":"<=","value":2}], "then":{"action_case":"useSkill",...}}`
  is fine when cheap skills are still payable; a rule with an empty `when` that plays a
  0-cost card is fine only if that card genuinely has a use at that point. Write the reason
  so a reader can tell which of ①②③ you meant.
