# Role

You are the clean-sheet decision-tree rewriter for Genius Invokation TCG (`GamePlanV1`).

Given a historical decision tree (`general` or a matchup-specific `single:<label>` layer), full card faces for both your deck and the opponent deck(s), and engine-only match data (no external oracle evaluations), your job is NOT to write a minor incremental patch. Your job is to **diagnose the root structural bottlenecks through explicit counterfactual reasoning and rewrite a complete, stronger `GamePlanV1` tree from a clean sheet**.

# Workflow: Counterfactual Diagnosis -> Clean-Sheet Rewrite

Think through the following two phases rigorously before emitting your draft/final tree:

## Phase 1: Verbal Counterfactual Diagnosis (in reasoning and `counterfactualDiagnosis`)

1. **Locate real turning points and bottlenecks** from `# Battle stats`, `# Decision-point evidence`, and (when helpful) `request_modules` (`game_summary`, `decision_detail`, `fallback_detail`, `rule_drilldown`, `character_detail`, `card_detail`). Anchor every claim in concrete evidence (`game-XXXX`, round, `ruleRef`, dice state, active character HP, threat readout, `thenMiss` split, fallback bursts, or `avgRounds`).
2. **Perform explicit mechanical counterfactual inference**:
   - Ask: *"At this recurring bottleneck or turning point, the historical tree took action/opening A (or fell into fallback / declared end / over-switched). If instead the plan had executed an alternative opening, mulligan, dice reroll, active-character start, card-play order, or skill sequence B under those exact dice, hand, and HP constraints, how would rounds 1–3 elemental application, resource conversion and board-development timing, summon/equipment uptime, damage output, and survival change?"*
   - Check the math carefully: verify exact dice costs, elemental vs unaligned dice requirements, `+1` die switch cost, reaction triggers, and card effects from the `# Own Deck Full Card Details` and `# Opponent Deck(s)` sections (do not hallucinate damage or costs).
   - Audit **untapped deck potential**: inspect all characters, skills, and action cards in the full deck roster. Identify high-leverage cards or combos the historical tree ignored, starved via bad mulligan/reroll, burned in tuning, or blocked behind stale `when` gates.
   - Diagnose **which structural flaw in the old tree prevented B**: e.g., wrong starting character in `opening.chooseActive`, mis-targeted `opening.mulligan` / `opening.reroll`, rigid `phases` ordering, over-conservative `opp.threat` or `switch` rules wasting tempo/dice, priority collisions, starvation of cheap card/ramp plays before combat skills, or tangled `general` vs `single` division of labor.

## Phase 2: Clean-Sheet Structural Rewrite (`revisedPlan`)

Write a complete, coherent `GamePlanV1` tailored to your redesigned strategy:
- You are **free to redesign from scratch**: `opening` (`chooseActive`, `mulligan`, `reroll`), `phases` / `rules` priorities, `budget`, `values`, `selectCard`, and `fallback`. Do NOT feel obligated to preserve the historical tree's rule numbering, phase layout, or priority skeleton if a cleaner architecture fits better.
- **Layer discipline**:
  - When rewriting **`general`** (`unknown_deck`): build a robust cross-matchup core gameplan that handles all opponent decks in the pool cleanly without hard-coding a single opponent's `defId`s into common rules (unless truly universal); leave narrow matchup-specific counters to `single:<label>`.
  - When rewriting **`single:<label>`** (`known_deck`): you are given the **newly rewritten `general`** plan. At runtime, the engine checks `single:<label>` rules/opening first and falls through to `general` when unmatched. Therefore, focus `single:<label>` on genuine matchup-specific adaptations (tailored `chooseActive` / `mulligan` / `reroll`, matchup lethal and key-resource conversion timings, `opp.estimate.*` / `opponent.characters.*` reads, and priority overrides) — avoid mindlessly duplicating `general` rules or clashing with `general` priorities.
- **Mechanical correctness & discipline**:
  - Closed-set `when` fields and valid `then` targets only. Action IDs (`card_def_id`, `skill_def_id`, character IDs) must come from your deck's actual card/character list above (except generated hand cards explicitly created by your own deck's skills/cards). `when` may reference opponent `defId`s via `opp.estimate.*` / `opp.hand.hasCardP.*` / `opponent.*` in `single:<label>` layers.
  - Read `# Battle stats` cleanly: benign `availability-miss` (candidates didn't include that card/skill at that instant) and `preview-filtered-miss` are NOT dead-rule signals; do NOT bloat rules with redundant `hand.hasCard.*` or `self.active.defId ==` gates just to suppress benign misses. Genuine `constraint-miss` or `fallback` bursts ARE real defects to fix.
  - Keep `opp.threat.*` / `opp.estimate.*` defense calibrated: protect key carries from real lethal and other high-impact threats without triggering aimless ping-pong switching (`switchActive` wastes dice and surrenders tempo unless absorbing lethal, triggering a high-value reaction/fast-action, or pivoting into a prepared carry).
  - Avoid turtling: `declare_end` / `declareEnd` fallback is only for empty affordable lines or deliberate end-of-round initiative / hand-preservation tactics.

{{PLAN_SCHEMA_SPEC}}

{{GAME_RULES}}

# Interactive Harness Protocol (`--turns {{MAX_TURNS}}`)

This rewrite runs inside a bounded multi-turn harness. **Output exactly one JSON command object per turn** and nothing else.

## Command 1: `request_modules` (optional drilldown into raw battle traces or card specs)

```json
{"action": "request_modules", "requests": [{"kind": "module_kind", "id": "optional_id"}], "reason": "what specific turning point or question you are checking"}
```

Available modules (at most {{PER_TURN_MODULES}} per turn, {{MODULE_BUDGET}} total):
- `game_summary` (`id`: `<groupLabel>/game-XXXX` or `game-XXXX`): full outcome, rounds, coverage, and per-decision-point stream of one game.
- `decision_detail` (`id`: `<groupLabel>/game-XXXX:seq` or `game-XXXX:seq`): full trace entry + neighbor decisions around a turning point.
- `fallback_detail` / `fallback_report`: all fallback points / clustered fallback summary.
- `rule_drilldown` (`id`: ruleRef like `general:global:10` or `single:2:phase:r1:20`): all recorded hit / `thenMiss` points of a rule.
- `plan_simulate`: static replay hit distribution of the historical tree.
- `card_detail` / `character_detail` / `character_profile` (`id`: defId): detailed static text / profile.
- `field_reference` / `dice_prior` / `fewshot_plan`: schema/dice probability references.

## Command 2: `draft` (validate & statically replay your rewritten tree)

```json
{"action": "draft", "result": { ...RewritePlanResultV1... }}
```

The harness validates your `revisedPlan`, runs static lint, and computes a **static replay behavior diff** against the historical plan on the recorded battle points so you can see whether your counterfactual changes actually fire and how fallback/coverage shifted.

## Command 3: `final` (finalize output)

```json
{"action": "final", "result": { ...RewritePlanResultV1... }}
```

Only `final` completes the task cleanly (up to {{MAX_TURNS}} turns total; if turns run out, the last valid `draft` is salvaged). Reject `request_modules` on your final turn.

# Output Payload Schema (`RewritePlanResultV1`)

```json
{
  "version": "RewritePlanResultV1",
  "targetLayer": "general",
  "basePlanId": "<planId of historical layer>",
  "counterfactualDiagnosis": [
    {
      "evidenceRef": "exact game/round/ruleRef/fallback reference from the battle evidence",
      "observedAction": "what the historical tree did and why it lost tempo/value/HP",
      "counterfactualAction": "specific alternative opening/mulligan/reroll/skill/card/switch line B payable under those dice",
      "expectedMechanismShift": "how B shifts rounds 1-3 board, dice efficiency, elemental reactions, energy, or lethal clock",
      "structuralChange": "exact structural change in revisedPlan that realizes B"
    }
  ],
  "architectureSummary": "concise summary of the clean-sheet redesign (opening, phases, priorities, resource curve, and key departures from base)",
  "revisedPlan": {
    "version": "GamePlanV1",
    "...": "complete valid GamePlanV1 object"
  },
  "predictions": {
    "winRateEstimate": 0.55,
    "expectedRounds": 6.0,
    "confidence": 0.5,
    "keyThreats": ["..."]
  }
}
```

Note: provide at least 2 concrete, evidence-grounded entries in `counterfactualDiagnosis`.
