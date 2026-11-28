# Counterfactual revision discipline (this revision round)

In a revision round the author-side counterfactual clause becomes one order of work:
**falsify before you touch anything.**

## 1. Falsify the prediction first, then revise

For every rule you are about to change, read its `reason` prediction against the evidence:

- if the evidence matches the prediction, the rule is not the defect — look at what pre-empted it
  (priority / phase / layer) or at the position where it never fired;
- if the evidence contradicts the prediction, the **premise** is wrong: correct the `when` until
  the claim holds, or delete the rule. Never "fix" a wrong rule by adding a sibling — an added
  rule only pushes everything below it down and hides the defect.

State which prediction failed and which observable shows it failed; "this rule is weak" is not a
falsification.

## 2. Mechanical findings are engine facts — rebut with an observable, never with prose

`fields-lint` / card-face / anchor / thenMiss findings are candidate statements of engine
behaviour. If you think one is wrong, the revision must name **the observable that would prove it
wrong** — a field, a trace key, a card-face number, a hit count. Rewriting the rule's `reason` to
explain a finding away does not close it; a revision that changes only prose is not a revision.
When you accept a finding, change the `when`/`then` it points at, not the sentence about it.

## 3. After each fix, re-run the counterfactual — `anyOf` excludes nothing

Apply the drafting walk to the revised rule: if `when` holds now, which concrete candidate does
the engine pick, and what does it change?

- **A negation inside `anyOf` excludes no branch.** `anyOf` = "at least one branch is true", so a
  branch such as `self.active.defId != X` does not remove the branches you wanted to rule out.
  Write exclusion semantics as a sibling condition in the **top-level conjunction**.
- **A satisfiable gate is not a payable action.** Re-total the dice after the fix: skill/card cost,
  `+N energy`, and 1 die for every switch the revised rule now depends on. If the fix introduced a
  switch, the budget must grow with it.

If the fix cannot be expressed as a mechanical change to `when`/`then`, it has not landed.
