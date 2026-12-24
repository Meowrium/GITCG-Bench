# V3 slow-rewrite contract (native `GamePlanV2`)

This run is the **V3 slow loop**: clean-sheet structural rewrite on the native V2 execution base, driven only by the contemporary evidence pool `E_r`. The rules below are the delta from the generic rewrite contract above; they are machine-checked, so a violation rejects the turn instead of being negotiated.

## 1. Output shape: native V2, no `script`

- `revisedPlan.version` **must be `"GamePlanV2"`**. A `GamePlanV1` payload is rejected: this arm rewrites the mesh itself, not a flat tree.
- `intents` **must be non-empty**. The mesh is the point of the form; an empty mesh is a rejected payload, not a stylistic choice.
- Every intent **must declare `rules`** (an empty array is legal, an omitted key is rejected).
- **No intent may carry `script`.** Option sequences are off in this arm: order belongs in `next` edges plus local rules, and a step engine the harness cannot statically replay must not be introduced.

## 2. General stage: an opening-axis / opener counterfactual is mandatory

`counterfactualDiagnosis` must contain **at least one item with `axisKind: "opening"`**, and that item must fill:

- `candidateOpenerDefIds`: the character defIds you are proposing to start with (subset of your own deck);
- `expectedOpeningLedger`: the opening-window ledger the change is supposed to buy (resources committed or left on whom, which key win-condition or tempo milestone becomes reachable sooner);
- `evidenceRef` / `observedAction` / `counterfactualAction` / `expectedMechanismShift` / `structuralChange` as usual.

The ledger must be computed from the card faces above (costs, energy, damage), never from memory. This is the item that breaks the historical opener anchoring: a rewrite that keeps the old first character without an explicit counterfactual is rejected.

## 3. Cross-layer contract: effective opener and `insertBefore`

- The portfolio's **effective opener is the General layer's `opening.chooseActive`**. A Single layer inherits it; it is not a second opening.
- A Single layer that starts a **different** first character must, on that differing entry:
  - carry a non-empty `when` holding a real opening condition (an observable board/hand fact) — do **not** invent an always-true condition to satisfy the check, and never condition on the opponent's hidden hand (`opp.hand.*` / `opp.estimate.*`);
  - carry a `reason` that **starts with `counterfactual:`** and names one of the General opener character defIds, together with the line the different first character actually enables (which actions, which dice/energy ledger).
- Single **floor** rules (`rules[]` / `phases[].rules[]`) default to an explicit `"insertBefore"` anchor naming the General rule they refine (`"global:<priority>"`, `"phase:<phaseId>:<priority>"`, or `"intent:<intentId>:<priority>"`). The anchor must exist in the **already finalized** General of this run: a dangling anchor is rejected because it would silently fall to the end of the chain. Do not put `insertBefore` on `intents[].rules[]`.

## 4. Evidence discipline: `E_r` only, recomputed numbers only

- The `# E_r metric evidence` section is **recomputed from audited engine-only records** of the contemporary evidence pool. Its numbers are authoritative; do not restate self-reported figures, do not average across pools, and do not infer values the section marks `unavailable` / `missing`.
- Boundary slices are **real** record points (`R1 = round 1 round-end`, `R2 = round 2 round-action-start`). A slice that is missing is missing — never substitute a neighbouring round, the other layer, or a zero.
- Do not ask for simulation modules (`plan_simulate` / `cf_simulate`): this arm has no execution simulator, and the request is answered as closed rather than served.

## 5. Failure means no adoptable artifact

If any stage fails (validation, cross-layer contract, or evidence binding), the run is **rejected**: the output directory keeps diagnostics only — there is no `plans/` and no portfolio manifest to adopt. Do not write a half-rewritten portfolio hoping it will be picked up.
