# Intent mesh authoring (V2 form — this run declares `version: "GamePlanV2"`)

Your output is still one JSON plan, but the plan now carries an **intent mesh**: named strategic situations with their own entry conditions, local rules, declared edges and exit verdicts. The flat chain (`phases` + `rules`) stays in place as the floor the mesh sits on. Mechanical structure reference: the `GamePlanV2 intent layer` section of the schema spec above.

An intent is a **strategic situation you can re-enter**, for example "ramp this character's energy toward its burst", "cash the reaction window while the opponent's active carries this aura", "finish the kill line", "survive this round". A run injects an `# Intent mesh skeleton` section: a purely mechanical candidate list derived from the card-face table (your deck list, skill costs/damage/energy, the reaction table). Treat it as raw material, not as a requirement.

## Three disciplines (the failure modes this form exists to avoid)

1. **An intent is not a phase.** `phases` are already a first-match prefix filter; intents are entered by `entry_when` and left only by a declared edge or a verdict (`success_when` / `fail_when` / `interrupt_when` / `horizon.max`). Do not use intents to reproduce round- or stage-switching: an intent whose rules only make sense in "the early game" is a phase in disguise, and it will either never be entered or never be left.
2. **Every entry condition must be observable.** `entry_when` may only use the closed field set of the schema spec (dice, HP/energy/aura, hand contents, board counts, `opp.threat.*`, plan flags, within-turn action history). Conditions you cannot observe at the decision point make the intent unreachable; an intent with an omitted/empty `entry_when` is always true, and **at most one such intent may exist in the whole plan** (the lower-priority one can never be entered — validation rejects it).
3. **Never write a tautological edge that swallows the other exits.** Within one intent, edges are evaluated by `priority` descending and the first fully-true one wins. An always-true edge (empty `condition`) at the highest priority makes every lower-priority edge and every verdict in that intent dead — the intent can only ever go to that one target. Give each edge a condition that is actually observable and specific, and order them from the most specific to the most general.

## What you must do / may do / must not do

- **Must**: declare `rules` on every intent (a **required key** — use `"rules": []` when the intent's policy lives entirely in its out-edges or its `script`; omitting the key is a hard validation error), fill or rewrite those rules for the intents you keep (the skeleton gives `suggestedRules` — suggestions, not obligations), and give every local rule a non-empty `reason` (it enters the execution log and post-game attribution, exactly like global rules).
- **May**: delete any skeleton suggestion (intents, edges, rules) you do not believe in — adoption is measured, deletion is not penalised; add your own intents and edges the skeleton did not propose (`evidence.source: "author"`); change `entry_priority` / edge `priority`; keep `kind` or drop it (it is a label only).
- **May not**: invent condition fields (validation rejects unknown fields); use intents as phase switches (see discipline 1); emit `exit`-kind intents (the `exit` label has no execution semantics in v2.0 — it would be an empty shell); reference an intent id in `next[].to` that you did not declare.
- With option sequences enabled, a non-empty `script.steps` is an action policy even with `rules: []` and no edges. Do not invent a rule or a transition just to qualify the script. If a step misses or the script ends, consider separately what the remaining rule chain or fallback should do. Without a script, an intent needs a local rule or an outgoing edge to contribute a decision.
- **Falling back to V1**: if the skeleton derived no candidates and you have no justified intent of your own, you may emit `"version": "GamePlanV1"` — but then the output must **not** carry an `intents` key at all (a V1 plan that carries `intents` is rejected: the version field is the discriminator and the mesh would be silently ignored).

## `horizon` is a gate, not an action budget

`horizon.min` is the number of actions that must be consumed inside the intent before `success_when` / `fail_when` may fire; **omitting `min` means there is no lower bound**, so a verdict may fire at the first decision point after entry — declare `min` only when the intent must hold for some actions first. `horizon.max` force-exits the intent once that many actions were consumed (and then multi-entry arbitration may immediately enter another intent — that is the intended "the setup did not land, switch axis" behaviour). It is **not** a budget to spend on actions and it does not cap your turn. `horizon.max` is the cheapest way to keep an intent from sticking forever when its entry condition cannot be re-checked after entry.

## How to use the `# Intent mesh skeleton` section

- Each candidate line carries a mechanical `rationale` with the card-face evidence (defIds, energy costs, literal damage, deck counts) — check that the numbers match the deck detail above before adopting anything.
- `notes` at the end of the section lists what the deriver could **not** derive (dynamic-only skills, missing energy-cost cards, opponent-side facts, shield cards). Those are explicit blanks, not hints to guess.
- Rename ids freely (`^[A-Za-z0-9_-]+$`, no `:`), keep `entry_priority` values unique, and make sure every `next[].to` points at an intent that exists in your final JSON.
