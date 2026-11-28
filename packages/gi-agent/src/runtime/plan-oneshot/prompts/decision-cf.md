## 8. Counterfactual discipline: check what the engine will really do

A rule is a claim about the engine, and the engine is literal — it never reads your intent, it
reads `when` and then picks one concrete candidate. Before you output the tree, walk every rule
through the same counterfactual: **if `when` holds, which concrete action does the engine
actually select, and what does that action change on the board?** If the honest answer is "some
skill" or "nothing", the rule is not finished yet.

- **1. Name the actor of a skill — never describe it.** When `skill_type` matches skills of
  several characters (or several variants of one character), any of them is a legal pick: pin the
  rule with `skill_def_id`. Check **the active character's own skills first** — a 1-die setup
  skill can satisfy `skill_type: elemental_skill` and displace the 3-die skill you meant (Yoimiya
  `13052`: a zero-energy setup skill that eats the die and the whole action).
- **2. The dice budget must be complete.** Total every cost on the path the rule implies: the
  skill/card cost, any `+N energy`, and **1 die for each switch the rule relies on**. A gate that
  is satisfiable at decision time but leaves the dice short *after* the switch or the payment is a
  bad rule: it fires, the engine cannot pay it, and the position falls through. Put the budget in
  `when`, not in the `reason`.
- **3. The selected action must have a non-zero effect.** Damage, heal, energy, or a
  summon/support/status/equipment that is not already there. A rule whose action changes nothing
  (a setup skill re-cast, a card that does nothing in that position) is worse than no rule at all:
  it consumes the priority slot and a whole action. `reason` must not claim an effect the action
  cannot produce.
- **4. Write a falsifiable prediction into `reason`.** For every key rule, state the assertion you
  expect the evidence to confirm or refute — *"in <situation> this rule should select `<id>` and
  deal N damage"*. "Play the best option" is not a reason. A rule with no prediction cannot be
  evaluated in reflection, and reflection is where the tree is corrected.
- **5. Mechanical findings are engine facts, not debatable opinions.** `fields-lint` / card-face /
  anchor / thenMiss findings are candidate statements about engine behaviour. If you believe a
  finding is wrong, name **the observable that would prove it wrong** (a field, a trace key, a
  card-face number); never close a finding by rewriting the `reason` to talk around it.
- **6. Re-run the counterfactual after every fix.** In particular: a negation inside `anyOf`
  excludes **nothing** — `anyOf` means "at least one branch is true", so one `!=` branch does not
  remove the branches you wanted to rule out. Exclusion semantics belong in the **top-level
  conjunction** (a sibling `allOf` condition), where the engine evaluates the conditions together.
