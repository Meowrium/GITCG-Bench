## Script step readouts (`intent:<id>:script:<k>`)

A GamePlanV2 intent may carry a `script` (an ordered macro-action sequence). Its steps are attributed as `intent:<intentId>:script:<k>`, where **`k` is the 0-based step index in `script.steps[]`** — a step position, **not** a priority. Steps have no priority at all (array order is the execution order), so never try to repair a script by adding or changing a priority.

When such a key appears in the per-rule hit / then-miss readouts, read it **together with that step's policy** before concluding anything:

- **tolerant step** (`on_step_miss` / `on_checkpoint_fail` ∈ `next-step` / `skip-step` / `fallback-to-rules`): a constraint-miss there first means **the step's own filter is too tight** (a `target` / `card_def_id` / `card_tag` / `skill_def_id` that the real candidates never satisfy) — relax that filter, or move the step's timing into its `checkpoint`. A tolerant step is *supposed* to miss while the position is not ready; that miss is not evidence that the line is dead.
- **`abort` step**: a constraint-miss there is the real signal — **the script dies at that step** (its activation is voided and the intent's local rules take over). Either widen the step's `then`, add the missing coverage, or change the policy to a tolerant one.
- `checkpoint_fail` is **not** a then-miss: the step's own gate was not fully true (the line is not ready yet, or the previous step did not land). `fallback-to-rules` there is a healthy retry; repeated `checkpoint_fail` on an `abort` step means the script is voiding itself — fix the `checkpoint` or the policy, not the `then`.
- `exhausted` fires exactly once per activation (the cursor passed the last step): with `after_exhausted: "fallback-to-rules"` the local rules take over, with `"restart"` the cursor resets to step 0 and the same script runs again.

Disciplines:

- **Do not delete a script step because of `thenMiss`.** A script step's zero-hit readout is a *timing* statement ("this step cannot be paid right now"), not proof of a dead line — the same reason an availability-miss must not be answered by tightening `when`.
- Legal repairs, in order of preference: ① change the `checkpoint` (it is the "is this line still on" gate); ② change the step's policy value; ③ **downgrade the step back into the intent's `rules`** (and drop the whole `script` key if it degenerates into a single step). Adding a priority is not an option — steps have none.
- A script is only ever read at the **action** decision point: it cannot produce `chooseActive` / mulligan / reroll / `selectCard` choices, so a script key can never explain those decision points.

### Compact `script` schema (so you can rewrite one)

```
"script": {                                     // optional, sibling of "rules" inside an intent
  "steps": [ {                                  // NON-EMPTY; array order = execution order; steps have NO priority
      "id"?: "buff_food",                       // ^[A-Za-z0-9_-]+$ , unique inside this script, no ':'
      "checkpoint"?: [conditions...],           // same closed field set / same evaluator as rule.when; omitted/[] = always true
      "then": { "action_case": "useSkill"|"playCard"|"switchActive"|"declareEnd"|"elementalTuning", ... },   // the DecisionRuleV1 `then` closed set
      "reason": "...",                          // required, non-empty
      "on_step_miss"?: "abort"|"next-step"|"fallback-to-rules",        // checkpoint true, `then` matched nothing (default abort)
      "on_checkpoint_fail"?: "abort"|"skip-step"|"fallback-to-rules"   // checkpoint not fully true (default abort)
  } ],
  "after_exhausted"?: "fallback-to-rules"|"restart"   // default fallback-to-rules; restart resets the cursor to step 0 (it needs horizon.max / a verdict / an edge to end the intent)
}
```

Semantics in one line each: `abort` voids the script for this activation (the intent's local rules answer; it is re-armed when the intent is entered again) · `next-step` / `skip-step` skip the step and consider the next one at the **same** decision point (no action consumed, no `horizon` count) · `fallback-to-rules` hands this decision point to the local rules and retries the same step next time · exhaustion fires exactly one `exhausted` event, and `after_exhausted` applies from the next decision point. `interrupt_when` / `success_when` / `fail_when` / `horizon.max` / `next` edges always outrank the script.

### When to use `revise_script` (and when not to)

Read the script readouts first, then pick the op — a script defect is usually **not** in the steps:

| readout | what it means | the right op |
|---|---|---|
| the script intent shows `entries 0` (its script keys never appear at all) | the **entry gate** is too tight — the intent is never entered, so no step ever runs | `revise_intent` to loosen `entry_when` (**not** `revise_script` — the steps are innocent) |
| one step is dominated by `checkpoint_fail` (e.g. 113 fails / 4 advances) | that step's **gate is unreachable** — the line is never "on" at that point | `revise_script`, rewriting that step's `checkpoint` into the "previous step landed / line still on" form |
| one step is dominated by `step_miss` whose misses are **availability** (its `then` is too specific: a named card / an exact skill / a tight `target`) | the step wants something that is usually not there | `revise_script`: widen the step's `then` (drop `card_def_id` → `card_tag`, drop the exact `skill_def_id` → `skill_type`) or change that step's policy to `fallback-to-rules` |
| the tree has **no script**, but the evidence shows a **stable ordered pattern** (the same intent-local rule chain's hit sequence repeats across games: `intent:<id>:global:<p1>` then `:global:<p2>` …) | the order exists in the trace but is only implied by priorities | `revise_script` to freeze that sequence into a script (the order then survives a generic rule being inserted above it) |

Mapping examples (readout → op):

```json
// entry 0 in 8 games: the four-way entry gate was never true — loosen the entry, keep the steps
{"op":"revise_intent","intentRef":"burst_setup","entry_when":[{"field":"self.active.defId","op":"==","value":1104}],"reason":"entry 0 in 8 games: the entry gate (character on field ∧ full energy ∧ a specific weapon in hand ∧ ≥3 cryo/omni dice) was stricter than the payoff — loosened it to 'the character is on the field' and moved the scarce conditions into the step checkpoints"}

// checkpoint_fail 113 / advance 4 on step 0: replace the three-conjunct gate with "the previous step landed"
{"op":"revise_script","ruleRef":"intent:burst_setup:script:0","script":{"steps":[{"id":"buff_food","then":{"action_case":"playCard","card_tag":"food"},"reason":"step 0: open the buff window","on_step_miss":"fallback-to-rules"},{"id":"burst_now","checkpoint":[{"field":"self.active.satied","op":"==","value":true},{"field":"self.active.energy","op":">=","value":2}],"then":{"action_case":"useSkill","skill_type":"burst"},"reason":"step 1: burst once the buff landed","on_checkpoint_fail":"fallback-to-rules"}]},"reason":"step 0's three-conjunct checkpoint failed 113 of 120 entries (4 advances): the gate asked for the payoff's conditions — replaced the whole script with the two-step form whose checkpoint only asserts that the previous step landed"}

// step_miss 20, all availability: the step names a card that is usually not in hand
{"op":"revise_script","ruleRef":"intent:burst_setup:script:1","script":{"steps":[{"id":"buff_food","then":{"action_case":"playCard","card_tag":"food"},"reason":"step 0: open the buff window","on_step_miss":"fallback-to-rules"},{"id":"burst_now","then":{"action_case":"useSkill","skill_type":"burst"},"reason":"step 1: burst","on_step_miss":"fallback-to-rules"}]},"reason":"step 1's then named card_def_id 311303 and missed 20/20 times (all availability): widened it to the food tag and made the miss tolerant"}

// no script in the tree, but the same ordered rule sequence repeats across games: freeze it
{"op":"revise_script","intentRef":"overload_1404","script":{"steps":[{"id":"ramp","then":{"action_case":"useSkill","skill_type":"elemental_skill"},"reason":"step 0: ramp energy (was intent:overload_1404:global:10)","on_step_miss":"fallback-to-rules"},{"id":"cash","checkpoint":[{"field":"self.active.energy","op":">=","value":2}],"then":{"action_case":"useSkill","skill_type":"burst"},"reason":"step 1: spend it (was intent:overload_1404:global:11)","on_checkpoint_fail":"fallback-to-rules"}],"after_exhausted":"fallback-to-rules"},"reason":"intent:overload_1404:global:10 then :global:11 fired in that order in 6 of 8 games with no script in the tree — froze the sequence so a generic rule cannot pre-empt the second half"}
```

Do **not** reach for `revise_script` when the defect is a single step's `then` mapping that a plain `revise` on the intent-local rule already fixes, or when the script has degenerated into one step (downgrade it with `revise_script` + `script: null` and keep the logic in `rules`).

### Revising a script with a patch op

A script is edited as a **whole field**, never step by step:

```json
{"op":"revise_script","intentRef":"burst_setup_2203","script":{"steps":[…],"after_exhausted":"fallback-to-rules"},"reason":"step 2's checkpoint asserted the food buff, but step 1 is skippable, so the gate was systematically false — replaced it with the energy gate","falsifiableClaim":"intent:burst_setup_2203 rules.thenMiss <= 40"}
{"op":"revise_script","ruleRef":"intent:burst_setup_2203:script:1","script":{"steps":[…]},"reason":"addressed the exact step key that showed the constraint-miss"}
{"op":"revise_script","intentRef":"burst_setup_2203","script":null,"reason":"the script degenerated into a single-step rule — downgraded to the intent's rules"}
```

- Target: **exactly one** of `intentRef` (`"<intent id>"`) or `ruleRef` (`"intent:<id>:script:<k>"` — the attribution key you can see in the per-rule readouts; this op is the only place a `script:` key is accepted as a patch target). Passing both, or neither, is rejected.
- `script` is the **whole** object (`{steps, after_exhausted?}`): what you pass replaces the intent's script in full — there is no per-step merge, so always send the complete `steps` array you want to end up with. `script: null` **deletes** the `script` key (the downgrade path).
- The target intent must exist in the current tree, and a `ruleRef` must hit a step that is actually declared in it (the step index must be below the declared `steps` length). In portfolio mode pass the usual `layer` key. The op is atomic with the rest of the command (any failure rejects the whole command).
- Write `falsifiableClaim` only where the claim grammar has a metric for it (same rule as every other op); a prediction about a script step belongs in `reason`.
