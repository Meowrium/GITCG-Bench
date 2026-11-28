# Intent scripts (`script`): an ordered action sequence inside one intent

A `script` is the one place in GamePlanV2 where a **sequence of actions that must happen in order** is written down as a first-class key. It is optional and sits next to `rules` inside a `PlanIntentV2`; an intent without `script` behaves exactly as before. Write one only when the *order itself* is the plan (setup → payoff, "do this first, then act on what it left behind"). A single-point policy (one condition → one action) belongs in `rules`, never in a script.

```
"script": {
  "steps": [                                    // required; NON-EMPTY; array order = execution order
    {
      "id": "buff_food",                        // optional: ^[A-Za-z0-9_-]+$ , unique inside this script, no ':'
      "checkpoint": [conditions...],            // optional; omitted/[] = always true — the step's own gate
      "then": { "action_case": "playCard", "card_tag": "food" },   // required; exactly the DecisionRuleV1 `then` closed set
      "reason": "step 1: ...",                  // required, non-empty (same discipline as a rule's reason)
      "on_step_miss": "fallback-to-rules",      // optional; checkpoint true but `then` matched nothing
      "on_checkpoint_fail": "fallback-to-rules" // optional; checkpoint not fully true
    }
  ],
  "after_exhausted": "fallback-to-rules"        // optional; "fallback-to-rules" (default) | "restart"
}
```

- `steps[]` — **array order is execution order** (see the array-order exception below). The cursor starts at step 0 when the intent is entered and advances only when a step is actually consumed as the chosen action, or is skipped by one of the two skip policies below. An empty `steps` array is rejected: omit the whole `script` key instead of writing a no-op script.
- `checkpoint` — the step's own gate, evaluated at the decision point where the cursor reaches that step and **before** `then` is matched, with exactly the same closed field set and the same evaluator as `rule.when` / `entry_when` / an edge `condition`. It means "did the previous step actually land / is this line still on" (e.g. `self.active.satied == true`, `self.active.energy >= 2`). A checkpoint is never evaluated for a step the cursor has not reached yet, so a step's checkpoint always sees the state left by the step before it.
- `then` — the action this step wants, using the **verbatim** `DecisionRuleV1.then` closed set: `action_case` ∈ `useSkill` / `playCard` / `switchActive` / `declareEnd` / `elementalTuning`; `skill_type` / `skill_def_id` only with `useSkill`; a numeric `target` is a character defId; `card_def_id` must exist in the card table; `card_tag` / `require_tag` (and `allow_effectless`) only with `playCard`; `discard` only with `elementalTuning`. Candidates are matched and tie-broken exactly like a rule's `then`.
- `reason` — required and non-empty, same discipline as a rule's `reason` (it enters the execution log and post-game attribution).
- `id` — a human/trace label only; it does not enter any attribution key (attribution uses the step index: `intent:<id>:script:<k>`, `k` = 0-based position in `steps[]`).
- A step may carry **no other key**. In particular there is **no `priority`** on a step (writing one is a hard `unknown key: priority` error) and there is **no `sets` / `setsTurn`** on a step — a script does not publish flags; hand progress to another intent through a `next` edge.

## Step policies: what happens when a step does not go through

`on_step_miss` is used when the `checkpoint` is fully true but `then` matched **no legal candidate** (the "then-miss" case). `on_checkpoint_fail` is used when the `checkpoint` is **not** fully true. Both default to `abort`. The three values mean exactly this — they are the only thing a script may decide about itself:

| value | valid for | what it does | cursor | after this decision point |
|---|---|---|---|---|
| `abort` | both keys | the script is **voided for this activation** (`scriptAborted`): this decision point and every remaining decision point of this activation go to the intent's local rule chain | frozen (no rewind, no skip) | re-armed when the intent is entered again (a fresh entry / edge / verdict re-entry resets it) |
| `next-step` | `on_step_miss` only | **skip this step** and keep considering the next step **at the same decision point**; no action is consumed and nothing counts toward `horizon` | +1 | the script stays alive |
| `skip-step` | `on_checkpoint_fail` only | same as above, for a failed checkpoint: skip this step and keep considering the next step at the same decision point; no action consumed, no `horizon` count | +1 | the script stays alive |
| `fallback-to-rules` | both keys | **this decision point** goes to the intent's local rule chain; the cursor does not move, so the next decision point tries this same step again ("cannot do it now — do it when it becomes possible") | unchanged | the script stays alive |

- None of the three values **leaves the intent**. Leaving is the job of `success_when` / `fail_when` / `interrupt_when` / `horizon.max` / a `next` edge — the script has no vote there.
- A skipped step (`next-step` / `skip-step`) does **not** consume an action, so it does not advance `horizon`; `horizon.max` is a gate on *actually consumed actions inside the intent*, never a budget for script length.
- Picking a policy: `abort` when "this step failing means the line is gone"; `fallback-to-rules` for card / skill steps that are simply not payable or not in hand **yet** (the local rules answer this decision point and the script retries the step later); the two skip values only when the step after the skipped one is still meaningful without it (see the caution below).

**Caution with `next-step` / `skip-step`:** the following steps' `checkpoint`s are usually written as "the previous step landed". If you skip a step, those checkpoints are evaluated on a board where the skipped step never happened — a checkpoint that asserts the skipped step's outcome will then be false. Only skip a step when the next step's checkpoint does not depend on it (or gate it accordingly).

## Exhaustion: `after_exhausted`

The script is **exhausted** when the cursor passes the last step. That happens in exactly two ways: the last step is consumed as the chosen action, or a tail step is skipped by `next-step` / `skip-step`. Either way the trace records **exactly one** `exhausted` event for that activation, and `after_exhausted` decides what the intent does from the **next** decision point on:

| value | meaning |
|---|---|
| `"fallback-to-rules"` (**default**, may be omitted) | the script is done for this activation; the intent's local `rules` answer every following decision point (until an edge / verdict leaves the intent, or the intent is entered again) |
| `"restart"` | the cursor **resets to step 0** and the script runs again from the top inside the same activation — the way to write a repeating combo (build → spend → build → spend) |

**`restart` needs a way out.** With `"restart"` the script never finishes on its own, so the intent must be able to exit some other way: `horizon.max` (the action-count gate), a verdict, or a `next` edge. The validator reports a warning when `"restart"` is used on an intent **without `horizon.max`**, because then the action-count gate cannot stop the loop.

## What the trace records (so you can read your own script back)

Each step the cursor reaches produces at most one event in the execution log: `advance` (this step was consumed as the chosen action), `step_miss` (checkpoint true, no legal candidate) and `checkpoint_fail` (checkpoint not fully true) together with the policy that was applied, `abort` (the script was voided for this activation), and — once per activation — `exhausted`. Attribution keys are `intent:<id>:script:<k>` with `k` the 0-based step index. These are the readouts reflection uses to tell "this step's filter is too tight" from "this line is dead".

## Array order: the one exception in GamePlanV2

- `intents[]` and `next[]` have **no order meaning** — they are ordered by `entry_priority` / edge `priority` (larger first).
- **`script.steps[]` is the only array in GamePlanV2 whose array order carries semantics**: index 0 first, then 1, and so on. That is exactly why steps have no `priority` field — there must be no second ordering mechanism to be confused with the sequence.

## Script steps outrank the intent's rules

While the intent is active, every step the cursor enters is placed **in front of the intent's local `rules`** (script step → local rules → phases/global rules). A script step is therefore the highest-priority thing that intent can do at that decision point. Before writing a script, decide exactly which local rule answers when the script aborts, falls back or is exhausted — that rule is not decoration, it is the path every remaining decision point takes.

**The script can never overrule the intent's own lifecycle.** At every decision point the engine first runs the intent's entry/verdict/edge machinery (evaluation order `horizon.max` → `interrupt_when` → `success_when` → `fail_when`, and the `next` edges after each consumed action) and only then looks at the script. Therefore:

> **`interrupt_when` / `success_when` / `fail_when` / `horizon.max` / `next` edges always outrank the script.** A rigid, badly written script cannot lock an intent in: the verdicts and edges run first at every single decision point, and no script policy value can exit an intent. The script only chooses the action at this decision point and moves its own cursor.

## Scripts vs. flags (`sets` / `setsTurn`): which facility to use

| dimension | `sets` / `setsTurn` flags | `script` |
|---|---|---|
| scope | loose links **across intents and rules** (any rule writes, any rule reads the flag) | a rigid sequence **inside one intent**; crossing an intent boundary needs a `next` edge |
| ordering guarantee | none — the payoff must outrank the generic rules, otherwise the chain is never even evaluated | yes — cursor + step order; the steps are placed before the intent's local rules |
| across an action window | a slow action hands the turn over, so a turn flag set by it is already cleared at the payoff and a cross-window setup must switch to `sets` | **immune to the turn/window boundary** (the cursor is intent-scoped, not turn-scoped) |
| branch / abort granularity | written as extra rules with negations | the four policy values above (skip / retry / abort) |
| counting | `flagsSet` in the trace, no counting field | attribution key `intent:<id>:script:<k>` (step index, **not** a priority) |

Use a flag when the two halves live in different rules or different intents; use a script when the two halves must happen in order inside one intent and the second one must be *considered* for certain.

## Coverage: a script only ever acts on `method = action`

| decision point | does `script` participate? |
|---|---|
| `choosePlanAction` (the action decision point) | **yes** — this is the only place a script is read |
| `chooseActive` (opening) | no |
| `switchHands` (mulligan and mid-game) | no |
| `rerollDice` | no |
| `selectCard` | no |

A script step only matches candidates on the action list, so it produces nothing for the other four decision kinds (switching hands / rerolling / selecting a card are engine RPC paths that the script cannot see). To command those, use `opening` entries and ordinary rules; those four paths are unchanged by `script`.

## Examples

**Example 1 — inside one intent: buff food first, then burst, retrying while the buff is not up yet.**

```jsonc
{
  "version": "GamePlanV2",
  "intents": [
    {
      "id": "burst_setup_2203",
      "kind": "setup",
      "entry_priority": 1000,
      "entry_when": [{ "field": "self.active.defId", "op": "==", "value": 2203 }],
      "horizon": { "min": 1, "max": 4 },
      "script": {
        "steps": [
          {
            "id": "buff_food",
            "then": { "action_case": "playCard", "card_tag": "food" },
            "reason": "step 1: play the food first to open the buff window (food is a fast action, so the turn does not pass here)",
            "on_step_miss": "fallback-to-rules"
          },
          {
            "id": "burst_now",
            "checkpoint": [
              { "field": "self.active.satied", "op": "==", "value": true },
              { "field": "self.active.energy", "op": ">=", "value": 2 }
            ],
            "then": { "action_case": "useSkill", "skill_type": "burst" },
            "reason": "step 2: burst only with the buff on and the energy full; while the checkpoint is false the script hands this decision point back to the local rules and retries the step later",
            "on_checkpoint_fail": "fallback-to-rules"
          }
        ],
        "after_exhausted": "fallback-to-rules"
      },
      "rules": [
        { "priority": 10, "when": [], "then": { "action_case": "useSkill", "skill_type": "normal_attack" },
          "reason": "the intent's own answer path for every decision point the script hands back (before step 0, on a fallback, after an abort, after exhaustion)" }
      ],
      "next": [{ "condition": [{ "field": "self.active.energy", "op": "==", "value": 0 }], "to": "recharge_2203", "priority": 100 }],
      "success_when": [],
      "fail_when": [{ "field": "self.active.alive", "op": "==", "value": false }],
      "evidence": { "source": "author", "confidence": 0.7 }
    },
    {
      "id": "recharge_2203",
      "kind": "setup",
      "entry_priority": 900,
      "entry_when": [{ "field": "self.active.energy", "op": "==", "value": 0 }],
      "rules": [
        { "priority": 10, "when": [], "then": { "action_case": "useSkill", "skill_type": "elemental_skill" },
          "reason": "the intent the edge above hands over to: rebuild energy after the burst spent it" }
      ]
    }
  ]
}
```

Both intents declare the required `rules` key (`[]` is allowed) and the edge target `recharge_2203` is declared in the same `intents` array (edge closure).

**Example 2 — the sequence crosses the turn hand-over: apply the aura first, cash the reaction when the turn comes back.**

```jsonc
"script": {
  "steps": [
    { "id": "aura_first",
      "then": { "action_case": "useSkill", "skill_type": "elemental_skill" },
      "checkpoint": [{ "field": "self.active.energy", "op": "<", "value": 2 }],
      "reason": "step 1: apply the aura first (a slow action, so the turn is handed over right after this step); the cursor is intent-scoped, so the order still holds when the turn comes back" },
    { "id": "cash_melt",
      "checkpoint": [{ "field": "opponent.active.aura", "op": "==", "value": "pyro" }],
      "then": { "action_case": "useSkill", "skill_type": "burst", "prefer_reaction": ["melt"] },
      "reason": "step 2: cash the melt when the opponent comes back still carrying the aura; if the aura is gone the checkpoint hands this decision point back to the local rules and the step is retried later",
      "on_checkpoint_fail": "fallback-to-rules" }
  ],
  "after_exhausted": "fallback-to-rules"
}
```

Note what example 2 does **not** need: because the cursor is intent-scoped rather than turn-scoped, the two steps keep their order across the hand-over — no match-scope flag, and no "the payoff must outrank the generic rules" workaround.

**Example 3 — a repeating combo: `restart` plus a way out.** With `after_exhausted: "restart"` the cursor goes back to step 0, so the same cycle repeats; `horizon.max` (or a verdict / an edge) is what eventually ends the intent.

```jsonc
"script": {
  "steps": [
    { "id": "charge", "then": { "action_case": "useSkill", "skill_type": "elemental_skill" }, "reason": "step 1: build energy" },
    { "id": "cash", "checkpoint": [{ "field": "self.active.energy", "op": ">=", "value": 2 }], "then": { "action_case": "useSkill", "skill_type": "burst" },
      "reason": "step 2: spend the energy", "on_checkpoint_fail": "fallback-to-rules" }
  ],
  "after_exhausted": "restart"
}
```

**Rejected forms (hard errors — do not write them).**

```jsonc
// wrong: steps have no priority — the array order is the order
{ "id": "burst_now", "priority": 20, "then": { "action_case": "useSkill", "skill_type": "burst" } }
// wrong: a step publishes no flags (hand progress to another intent with a next edge)
{ "id": "burst_now", "then": { "action_case": "useSkill", "skill_type": "burst" }, "sets": ["burst_done"] }
// wrong: an unknown policy value (only abort / next-step / skip-step / fallback-to-rules exist; the two skip values are key-specific)
{ "id": "burst_now", "then": { "action_case": "useSkill", "skill_type": "burst" }, "on_checkpoint_fail": "retry" }
// wrong: an empty script is a no-op — omit the script key instead
"script": { "steps": [] }
```
