# patch revision protocol (enabled this round)

Revision **does not resend the full plan**: you submit restricted ops and the harness merges them server-side into the **current decision tree** (the original plan + patches already merged this round), validates the merged result, and sends it back. Rules not touched by any op are kept exactly as they are — this is a hard discipline: only touch rules with evidence supporting the change.

## Command: patch

```json
{"action": "patch", "ops": [...], "predictionPostmortem": "prediction-gap postmortem (provide with the first patch)", "predictions": {"winRateEstimate": 0.4, "expectedRounds": 7, "confidence": 0.5, "keyThreats": ["..."]}}
```

`predictions` must refill all fields (can be provided together with the postmortem on any patch). On an **atomic commit** (below) the command's `predictions` are merged into the committed tree before the planId is recomputed, so a tested package whose predictions differ from the current tree can be reproduced exactly.

## Atomic commit: the `atomicSet` key

A composite package (route-audit branch `composite_rewrite`) has to land as **one** patch, not as several partial patches. Add `atomicSet` to the patch command:

```json
{"action": "patch", "ops": [...],
 "atomicSet": {"planId": "<the merged package's content-addressed planId — the audited candidate planId>",
               "candidatePlan": {"sha256": "<64 hex>", "planId": "<12 hex>", "parentPlanId": "<12 hex> or null", "diffSummary": {"opening": 23, "rules": 314}}}}
```

**Server-side audited payload (recommended for `composite_rewrite`)**: instead of sending `ops`, send `useCandidateOps` and the audited ops sha256:

```json
{"action": "patch",
 "atomicSet": {"useCandidateOps": true, "candidateOpsSha256": "<audited ops sha256>",
               "planId": "<candidate planId>", "candidatePlan": {"sha256": "...", "planId": "...", "parentPlanId": "...", "diffSummary": {"opening": 23, "rules": 314}}}}
```

The harness then applies the audited candidate's canonical op group **and its tested predictions** itself. **Predictions are part of the payload**: with `useCandidateOps` omit `predictions` entirely (recommended); if the candidate line prints no tested predictions, omit `predictions` in every mode — any value changes the merged planId and is rejected in preflight, so drop it first. Hand-written mode must copy the printed tested predictions exactly when they exist. Do not send `ops` (it is rejected) and do not send different `predictions` (the audited payload owns the content; a different value is rejected in preflight). Only `composite_rewrite`'s first atomic commit accepts this mode. Once a `useCandidateOps` commit is accepted — or any hand-written atomic commit carrying `candidatePlan` — the tested tree is final: the next command must be a bare final. Later patches / switch_route / draft / full final are rejected; a rejected patch / switch_route is a free re-ask (one per run) so you can switch to a bare final in the same run, though repeating the same violation consumes turns. Any further change needs a new pre-registration; a bare atomicSet without candidatePlan does not lock. Hand-written ops remain supported, but then the command must carry exactly the tested predictions when the candidate changed them — ops that look right with different predictions still fail the merged-planId check.

- **All or nothing.** The server merges the whole op group, finalises the tree exactly like a full draft, recomputes the content-addressed `planId`, and compares it with `atomicSet.planId`. Any mismatch rejects the **whole group** and leaves the working tree unchanged (no partial application). A match advances the tree and records a content-addressed `patchSetId` plus the whole-package binding in the reflection sidecar.
- **The declared planId is not a guess.** On `composite_rewrite` it is the tested candidate's planId printed on the candidate line; `candidatePlan` is printed there too and must be copied verbatim. The equality check is what proves that the committed package **is** the tested package — a patch that copies only the opening section can never match it.
- An atomic commit may carry up to 128 ops (the ordinary {{MAX_OPS}}-op limit applies to patches without `atomicSet`). Older patches without `atomicSet` are unchanged.
- After an atomic commit, continue with ordinary local patch ops; never send a second `atomicSet`, and never resend the package as a full draft/final.

## op types (closed set)

| op | fields | semantics |
|---|---|---|
| `revise` | `ruleRef`, `when`?, `then`?, `sets?: null`, `setsTurn?: null`, `reason`, `falsifiableClaim`? | rewrite an existing rule: give **at least one of `when` / `then` / `sets: null` / `setsTurn: null`** (omitted ones keep their original values; passing `null` for `sets`/`setsTurn` unbinds a dead flag writer while preserving the rule) — a `revise` that only rewrites prose is rejected, because a reason-only rewrite is not a revision; priority is unchanged (blame keys stay stable) |
| `remove` | `ruleRef`, `reason`, `falsifiableClaim`? | delete a rule (before deleting, confirm some new rule takes over its matching scenarios, except thenMiss dead rules) |
| `add` | `scope`?, `position`?, `when`?, `then`, `reason`, `falsifiableClaim`? | add a rule; `scope` is `"global"` (default) or a **bare phaseId** (`"early_game"` — **not** `"phase:early_game"`, that prefixed form belongs to `ruleRef`); `position` defaults to `"end"` (evaluated last) and may be `"start"` or `{"before": "global:5"}` / `{"after": "global:5"}` (exactly one of before/after, and the anchor rule must live in the same chain as `scope`) — the harness inserts with a half priority and does not reorder existing rules |
| `set_fallback` | `policy`, `reason` | change the fallback policy (baseline / conservative / declare_end) |
| `revise_opening` | `section` (`"chooseActive"` / `"mulligan"` / `"reroll"`), `entries` (the **whole** new section, or `null` to clear it), `reason`, `falsifiableClaim`? | replace one opening section wholesale — the opening route (which character starts / what the initial hand keeps / which dice are rerolled) is a revision target, not a reason to resend the tree (see "Opening revisions" below) |
| `revise_budget` | `layer` (portfolio only), `perTurn` (the **whole** new `budget.perTurn` table, or `null` to **remove the `budget` section**), `reason`, `falsifiableClaim`? | replace the plan-level **dice-budget section** wholesale — this is the op that expresses "the top-level quota itself is wrong" (loosen / retune / delete it), and therefore the op a **strength** prediction hangs on (see "Plan-level sections" below) |
| `revise_values` | `layer` (portfolio only), `values` (the **whole** new value table, or `null` to remove the `values` section), `reason`, `falsifiableClaim`? | replace the plan-level **declared value table** (`values`) wholesale |
@@TELEMETRY_PATCH_OPS@@

- `reason` is **mandatory on every op** (it enters the verdicts audit chain); a `revise` must additionally change `when` or `then`. Reason-only prose pruning has no patch op: do it with a full draft/final (or leave it alone).
- A patch op rewrites the `when` / `then` / `reason` of an existing rule, clears dead flag writers (`sets: null` / `setsTurn: null` on `revise` to preserve the rule's tactical action instead of deleting it), or (with `revise_opening` / `revise_budget` / `revise_values`) one whole **section** — an opening section or a plan-level section. **Adding or rewriting flag writers (`sets` / `setsTurn` arrays) is not expressible as patch ops**: to add or change flag writer arrays you must submit a full draft/final carrying the whole tree (in patch mode that overwrites the merged patches, so confirm with `"overwritePatches": true`).
- `ruleRef` has the form `global:5` / `phase:burst:20` / `intent:<intentId>:global:<priority>` (closed set: it must exist in the tree **as it was before this command** — a rule you added earlier in the same command cannot be addressed yet; submit it as the next patch command). The opening anchor `opening:0` is **not** accepted here (opening entries have no priority) — use `revise_opening` for that section.
- **`scope` vs `ruleRef` forms differ by the `phase:` prefix**: `add.scope` takes the bare phaseId (`"early_game"`), while the same chain's rules are addressed as `phase:early_game:20` in `ruleRef` and in `position` anchors. The digest and the `# Intent mesh` lines print phase rules in the prefixed form — do not copy that prefix into `scope`; `"phase:early_game"` is rejected and the error lists the phaseIds the current tree actually declares.
- One patch carries at most {{MAX_OPS}} ops; if you need more, submit several patches.
- Every op must carry a `reason` (citing concrete evidence: statistics / game-N:seq / rule_drilldown results). A `falsifiableClaim` is only for the **mesh** metrics documented below: when your assertion is a rule-level one (perRuleHits / coverage / fallback rate), put that sentence in `reason` and leave the claim out — a prose claim lands `unparsable` and verifies nothing (the ablation arm reads `reason`).
- `falsifiableClaim` may also anchor **numeric checks** (these revisions produce no thenMiss/fallback signal, so they must be re-verified via the card-face/anchor check sections or an ablation arm): cost assertions ("after changing the dice gate from 4 electro to 3 electro, that card-face check finding should disappear"), HP thresholds ("after changing the threshold to ≤10 it no longer trips the HP-cap check"), damage values ("after changing damage_min to 3 it no longer exceeds base damage +2").

## Opening revisions: the `revise_opening` op

The three opening sections **are** expressible: a wrong **opening route** — which character starts, what the initial hand keeps, which dice are rerolled — is a first-class revision target. Do not resend the whole tree (and do not give up on the idea) because the defect is in the opening; submit `revise_opening`.

```json
{"op":"revise_opening","section":"chooseActive","entries":[{"characterDefId":1306,"reason":"the cheapest starter trades away first in games 3/5/7; 1306 keeps the same dice curve and survives the burst turn"}],"reason":"the opening character, not the rule mapping, is the defect — the fallback rate concentrates in rounds 1-2 in 6 of 8 games"}
```

- `section` picks one of the three sections (`chooseActive` / `mulligan` / `reroll`); one op rewrites one section.
- `entries` is the section **in full**: entries you do not list are deleted (`null` clears the section). There is **no per-entry splice**, so a one-entry change to a long section means re-emitting the rest of it — if a section is long (e.g. a 15-entry mulligan list), a full draft/final is the cheaper channel and this op is for the short, route-level sections.
- Entry fields are exactly the ones the plan schema spec documents for those sections (`chooseActive`: `{when?, characterDefId, reason}`; `mulligan`: `{when?, keep? | toss? (cardDefId | cardTag), reason}`; `reroll`: `{when?, keepElements[], minKeep?, reason}`). They are checked by the **same** `validateGamePlan` + lint pass a full draft goes through: a character/card defId outside your deck, an unknown `cardTag` / `keepElements` value or a malformed entry is repaired or rejected exactly as in a full draft, and the feedback tells you which entry was dropped.
- `ruleRef: "opening:0"` is the key the execution log attributes opening decisions to, but it is **not** a `revise` / `remove` target (the entries carry no priority and are evaluated in array order) — those two ops reject it and point back here.
- **Static replay measures opening changes too**: the replay corpus carries the historical opening decision points (`chooseActive` / `switchHands` = mulligan / `rerollDice`) alongside the `action` points, and after every merge that touches a section the feedback reports an `opening replay (...)` line: per section `changed/measured`. **measured** counts the archived opening points whose state carried a signature and could therefore be re-decided statically; **changed** counts those on which your revised section decides differently from the tree you were given (sample form: `chooseActive 1/3 changed` plus `opening decision changes: game-0003:seq1 chooseActive 1305 → 1206`).
  - `changed 0/N` (spelled `no-op opening diff`) is a **verified** readout: on those N archived, evaluable opening points your revision picks exactly what the current tree picks. It does not mean the revision is worthless — it means this corpus (the games that were actually played) contains no point where the decision flips. **Read it for exactly that and nothing more**: it is NOT proof that the current route is healthy, it does NOT cover unarchived positions, and it is NOT a strength or route-correctness result. Saving dice/no-op on the archived points can coexist with a wrong opening route (the corpus is the games that were actually played, not a search over alternatives), and a revision that never flips a point may still be the right one. Never cite it as route-audit evidence (`--route-audit` rejects `replay:`-shaped refs), and never use it to justify branch=keep.
  - `not measurable` is a different kind of statement: those points were dropped (no signature) or could not be re-decided. Lean-trace runs never archive the roll-time state, so a `reroll` section is typically not measurable there. Never read `not measurable` as "no change", and never as "the replay is broken".
  - The opening diff only covers the three opening sections; it is blind to effects that show up in later actions. Strength still has to come from re-running games (an ablation arm reads your `reason`).
- The mesh-claim grammar has no opening metric, and the opening replay diff is this op's mechanical feedback (it is computed after the merge, while a claim is evaluated against the evidence run) — so leave `falsifiableClaim` **out** on `revise_opening`: a prose claim is recorded as `unparsable` and verifies nothing. Put the prediction in `reason` ("after this change the opening should keep the fire dice in short-dice games, …") instead.
  - **Exception — a strength prediction**: if the opening revision is the revision whose whole point is a strength effect, do not let the prediction die in `reason`. The result-metric family (`plan.winRate >= <pp>` / `plan.avgRounds <= <n>`) **is** the grammar for exactly that assertion and is evaluated deferred — attach it to **this op** (see "Where a claim goes"): the op-level claim is the only channel the paired gate reads.

## Plan-level sections: the `revise_budget` / `revise_values` ops

The plan-level **dice-budget** section (`budget.perTurn`) and the **declared value table** (`values`) are expressible as patch ops. These are the ops for "the quota itself is wrong" — no rule op can loosen, retune or delete a top-level quota (`revise` / `add` only rewrite a rule body; flag writers are not expressible), which used to make the single most valuable revision of all — *the budget hard-gate starves the plan, drop it* — inexpressible in patch mode.

```json
{"op":"revise_budget","perTurn":[{"when":[{"field":"self.active.defId","op":"==","value":1306}],"diceMax":4}],"reason":"the 2-dice quota on 1306 starves the turn: 130/550 decision points ended the round with 4.9 dice left on average, and global:33 (dice.total >= 3) went 26 thenMiss → 155 while every one of them stayed benign availability","falsifiableClaim":"plan.winRate >= 5"}
{"op":"revise_budget","perTurn":null,"reason":"the quota has no version that is not a hard filter (the gate reads 'spent >= diceMax' and then filters every net-cost candidate): after dropping it the fallback share should fall and the average forfeited dice goes to zero","falsifiableClaim":"plan.winRate >= 3"}
{"op":"revise_values","values":{"defId:332006":{"value":3},"tag:food":{"value":1,"perDie":0.5}},"reason":"the declared value table is the only declared_value input the tree's tie-break reads, and the measured play share says food is undervalued","falsifiableClaim":"plan.avgRounds <= -0.3"}
```

- `revise_budget` replaces **`budget.perTurn` in full**: `perTurn` is the complete new `{when, diceMax}` table (shape in the plan schema spec); `perTurn: null` **removes the `budget` section entirely** — the plan goes back to "no quota", which is the behaviour of a tree that never declared one. An **empty array is rejected** (a budget section must carry a non-empty table): use `null` to drop the section. The section is created when the current tree has none.
- `revise_values` replaces the whole `values` table (`"defId:<id>"` / `"tag:<tag>"` → `{value, perDie?}`); `values: null` removes it.
- Whole-section discipline (same as `revise_opening`): there is no per-entry splice — an entry you do not re-emit is deleted. Entry legality (non-empty `when`, a positive-integer `diceMax`, the value-key syntax, the numeric domain) is judged by the **same** `validateGamePlan` + lint pass a full draft goes through, and the merge feedback names the illegal entry.
- The mechanical readout of a section op is the merge diff like any other op (rule count / static replay), so **the claim is where the strength prediction goes** — see the next section.

## Where a claim goes: the verdict layer vs the op layer

`falsifiableClaim` appears in two different objects, and one discipline covers both:

- **Op layer (`ops[].falsifiableClaim`) — this is what the harness evaluates.** Write one claim string only where the grammar has a metric for the assertion (the mesh metrics below, plus the result-metric family). A rule-level assertion (perRuleHits / coverage / fallback rate / constraint-miss / a card-face finding going away) has no metric here: put that sentence in `reason` and **omit the claim from the op**.
- **Verdict layer (`ruleVerdicts[].falsifiableClaim`) — a strength prediction is expected, but it must be written on the evaluable op.** Verdicts are the ablation pipeline's audit trail and a verdict may carry a claim; the claims that are ever mechanically settled, however, are the ones attached to an **op** (`evaluateMeshClaims` reads `appliedOps[].falsifiableClaim`). So when a verdict's point is a strength effect, pair that verdict with the op that **carries** the revision (`revise_budget` / `revise_values` / `revise_opening` / the rule op you submitted) and put the claim on that op — a strength prediction that exists only in `ruleVerdicts` is never settled, and one written as free prose is recorded as `unparsable`.
- **Top-level section revisions are exactly where the result metrics belong.** "Dropping the quota should lift the paired win rate by ≥3pp" is `falsifiableClaim: "plan.winRate >= 3"` **on the `revise_budget` op**: it is registered `deferred` at merge time and settled afterwards by the paired strength gate (`--strength-gate`) or an offline `plan:gate` / `plan:arena` run (N≥20). Do not leave that number in `reason` only, and do not turn it into a prose claim.
- **Omission is legal and is not a protocol error**: where no metric exists for the assertion, the sentence stays in `reason` / `justification` and the claim stays out. The only thing never accepted is a claim in another shape (a free sentence, Chinese text, "perRuleHits should rise") — that lands `unparsable`, verifies nothing, and comes back as a claim issue.


## Intent-layer op types (P3; GamePlanV2 trees only — a V1 tree rejects them)

The intent layer of the `# Intent mesh` section is patchable with four dedicated ops (plus the intent-local ruleRef form). Use them when the defect is in the mesh (an intent never entered, an edge that never fires, a whole coverage hole), not in a single rule body:

| op | fields | semantics |
|---|---|---|
| `revise_intent` | `intentRef`, plus **at least one** of `kind` / `label` / `entry_when` / `entry_priority` / `horizon` / `success_when` / `fail_when` / `interrupt_when`, `reason`, `falsifiableClaim`? | whole-field replacement on one intent: the fields you pass are replaced, the others keep their values, and `null` clears an optional key (never a partial merge inside a field) |
| `add_intent` | `intent` (the **whole** intent object: `id`, `entry_priority`, `rules`, plus optional `kind` / `entry_when` / `next` / `horizon` / `success_when` / `fail_when` / `interrupt_when` / `evidence`), `position`? (`"start"` / `"end"` / `{"afterIntentRef": "<intentId>"}`), `reason`, `falsifiableClaim`? | append a new intent; array order carries no semantics, `entry_priority` arbitrates which intent is entered |
| `remove_intent` | `intentRef`, `inEdges`? (`"remove"` / `"keep"`), `reason`, `falsifiableClaim`? | delete the intent together with **all of its out-edges**; inbound edges must be handled explicitly (see guards) |
| `revise_edge` | `from` (source intent id), `edge` (`{"to": "<intentId>", "priority": <number>}` = the locating key of an existing declared edge), plus **at least one** of `condition` / `to` / `priority`, `reason`, `falsifiableClaim`? | rewrite one declared edge; changing `to` must keep the edge closure |

One-line examples (one per op):

```json
{"op":"revise_intent","intentRef":"survive_round","entry_when":[{"field":"self.active.hp","op":"<=","value":4}],"reason":"its entry gate fires too late: entries 3 in 16 games","falsifiableClaim":"intent:survive_round entries >= 6"}
{"op":"add_intent","intent":{"id":"pivot_burst","entry_priority":1400,"entry_when":[{"field":"dice.total","op":">=","value":5}],"rules":[{"priority":10,"then":{"action_case":"switchActive","target":"opponent.active"},"reason":"pivot window"}]},"reason":"the fallback holes cluster around a pivot the current intents cannot express","falsifiableClaim":"intents >= 4"}
{"op":"remove_intent","intentRef":"dead_intent","inEdges":"remove","reason":"entries 0 and edgeIn 0 across 16 games — it never activated, so drop its one inbound edge too","falsifiableClaim":"orphanIntents == 0"}
{"op":"revise_edge","from":"overload_1404","edge":{"to":"burst_window","priority":100},"condition":[{"field":"plan.flag.ramped","op":"==","value":true}],"reason":"the edge fired 1 of 190 source decisions: its condition almost never holds","falsifiableClaim":"edge:overload_1404->burst_window@100 fireRate > 0"}
```

Guards — any failure rejects the **whole command atomically** (nothing is partially applied):

- every `intentRef` / `from` / `edge.to` / `position.afterIntentRef` must exist in the current tree, and `add_intent` must use a **fresh** intent id (ids match `[A-Za-z0-9_-]+`);
- `entry_priority` is always explicit and must stay **unique across intents** (the largest value wins the multi-entry arbitration, so the same number twice is rejected);
- **edge closure**: every declared `next[].to` must name a declared intent, and `revise_edge.to` must be a declared intent id — repoint first, then delete;
- `remove_intent` on an intent that still has inbound edges is rejected unless you pass `inEdges:"remove"` (which drops those edges as well);
- **unique priorities**: two edges out of the same `from` cannot share a `priority`, and two local rules inside one intent cannot share a `priority`;
- intent-local **rules** are addressed with the ruleRef form `intent:<intentId>:global:<priority>` (`revise` / `remove`), and `add` appends inside that intent with `"intentRef":"<intentId>"` (then `scope` must be omitted or `"global"`) — e.g. `{"op":"revise","ruleRef":"intent:burst_window:global:100","when":[…],"reason":"…"}`;
- intent-local ruleRefs carry **no** layer prefix (single-tree form only); in portfolio mode use the four whole-intent ops with an explicit `layer` key.

# Falsifiable claims (mesh)

`falsifiableClaim` is not free prose in this mode: the harness parses it as a **mechanical mesh claim** and evaluates it against the evidence run's intent trace and static mesh readouts (the same numbers the `# Intent mesh` section prints). Anything in another shape — a free sentence, Chinese text, "perRuleHits should rise" — is recorded as `unparsable`, verifies nothing about the revision, and comes back in the merge feedback as a **claim issue** quoting the expected grammar and the text you sent. **Write claims in the English grammar form below**, even when `reason` or your analysis is in another language — and when the grammar has no metric for what you want to assert, **omit `falsifiableClaim`** (see Discipline).

Grammar (case-sensitive metric names and operators, whitespace-tolerant, the value is one literal number or `true` / `false`; `<id>` matches `[A-Za-z0-9_-]+`):

```text
intent:<id> <metric> <op> <value>
    metrics: entries | activations | edgeIn | decisions | actions | actions.min | actions.median | actions.max
             | verdicts.success | verdicts.fail | verdicts.interrupt | verdicts.maxActions
             | rules.hits | rules.thenMiss | rules.constraint | rules.availability | rules.previewFiltered
             | (the digest synonyms also parse: hits / ruleHits / perRuleHits, thenMiss, constraint-miss, availability, previewFiltered
             |  — comparison words such as "more" / "increase" / "turns positive" do not)
edge:<from>-><to>[@<priority>] <metric> <op> <value>
    metrics: fires | fireRate | sourceDecisions | priority | declared | shadowed
<metric> <op> <value>
    structure metrics: unreachableEdges | orphanIntents | unreachableIntents | entryShadowedIntents | danglingEdges
             | fireRateNa | intents | intentEdges | edges | zeroIntent
    adoption metric:   authorAttemptedMesh
```

`<op>` is one of `>=` `<=` `==` `!=` `>` `<` (booleans only compare with `==` / `!=`). The claim must be the **whole string** — `intent:burst_window entries >= 1`, not a clause inside a sentence (a sentence is at best salvaged by extracting its first grammar fragment, and everything else in it is dropped; a claim that only *describes* the intent layer parses to nothing).

Examples (one per class, each with why it is checkable):

- intent — `intent:burst_window entries >= 1`: the intent trace counts how many times that intent was entered, and the `# Intent mesh` line for `burst_window` prints `entries <n>`.
- edge — `edge:overload_1404->burst_window@100 fireRate > 0`: `fireRate` is `fires / source-intent decisions` for exactly that declared edge, and the `@100` qualifier must match its declared priority.
- structure — `unreachableEdges == 0`: a static mesh readout (the topology line prints the same list); `orphanIntents == 0` and `fireRateNa == 0` work the same way.
- adoption — `authorAttemptedMesh == true`: the tree declares both intents and edges.

Where a claim is **not** accepted — the shape actually measured in the 2026-09-21 laixiao series (every rule-level claim was prose; all of them landed `unparsable`, so no assertion was ever mechanically verified):

```json
{"op":"revise","ruleRef":"global:6","when":[{"field":"round","op":"<=","value":2}],"reason":"the gate is too tight, loosen it","falsifiableClaim":"global:6 perRuleHits should turn positive while coverage stays >= 87%"}
```

The same op written correctly — the prediction moves into `reason`, the claim is omitted (the revision is still verified: static replay diff on merge + the ablation arm reads `reason`):

```json
{"op":"revise","ruleRef":"global:6","when":[{"field":"round","op":"<=","value":2}],"reason":"the dice gate is too tight: global:6 perRuleHits=0 with thenMiss=1 in 8 games, so after loosening the gate its perRuleHits should turn positive while coverage stays >= 87%"}
```

Discipline:

- **Write a claim only where this grammar has a metric.** The grammar names intent / edge / structure / adoption readouts only. A rule-level assertion — `global:6 perRuleHits` turning positive, coverage holding, the fallback rate not rising, constraint-miss going to zero, a card-face finding disappearing — has no metric here: put that sentence in `reason` and **omit `falsifiableClaim` from the op**. The one exception is the plan-level result-metric family: `plan.winRate >= <pp>` / `plan.avgRounds <= <n>` parse as valid claims and are evaluated **deferred** — settled by the pairing gate (`--strength-gate`) or an offline `plan:gate` / `plan:arena` report, not at merge time — so write them only when you mean a pairing-verified strength prediction. Never write it into `falsifiableClaim`: a prose claim is `unparsable`, verifies nothing, and is returned to you as a claim issue. Rule-level `revise` / `remove` / `add` on a tree **without** an intent layer (`zeroIntent`) therefore carry **no** claim — the one metric that parses there (`zeroIntent == true`) says nothing about your revision. The same holds for `set_fallback` (no metric at all) and for `revise_opening` (its mechanical readout is the `opening replay (...)` diff line, not a claim): omit the claim rather than writing prose. **`revise_budget` / `revise_values` are the exception to that exception**: a top-level section revision is the carrier of a strength prediction, so a `plan.winRate >= <pp>` / `plan.avgRounds <= <n>` claim belongs **on that op** (see "Where a claim goes") — attaching it there is not prose, and leaving the strength expectation only in `reason` means nothing ever settles it.
- The metric vocabulary tolerates the digest synonyms for the intent-local rule readouts (`hits` / `perRuleHits` / `ruleHits` = `rules.hits`, `thenMiss`, `constraint-miss`, `availability`, `previewFiltered`), but **not** comparison words: `intent:A perRuleHits >= 1` parses and is evaluated, while `intent:A perRuleHits increase` / `intent:A hits more` carry no number and stay `unparsable`.
- Prefer metrics the `# Intent mesh` lines actually print numbers for: a metric that is `n/a` in the evidence (bare `actions` / `actions.*` when the intent never activated, `fireRate` when the source intent was never active, `rules.*` when the intent declares no local rule) evaluates as `no-target`, not `hit`.
- Numbers must be literals taken from the evidence (e.g. `intent:survive_round rules.thenMiss <= 70` against the printed `thenMiss`). `n/a`, comparisons against words, two claims joined by "and", and whole sentences are all rejected.
- A claim about the part of the mesh you are actually touching is worth more than a generic one: prefer the intent/edge you revised (`intent:<id> …` / `edge:<from>-><to>@<p> …`) or the topology readout your change targets (`orphanIntents == 0`, `unreachableEdges == 0`, `fireRateNa == 0`, `authorAttemptedMesh == true`). Repeating one generic structure claim for every op tells the ablation pipeline nothing.
- Coverage / fallback / win-rate gates are still verified by the ablation arm from your `reason`, so you lose nothing by moving them out of the claim.

## Authorization boundary (hard constraints)

- A patch only affects **this side's current decision tree** (held by the harness; you do not resend the full text); ops are pure data with no file paths and cannot touch other plans.
- System fields such as `context` / `author` / `planId` / `parentPlanId` are not expressible in ops; an unknown key inside an op causes the whole op to be rejected. (`opening` **is** expressible through its own op — `revise_opening`, see above.) The lineage field `derivedFromPlanId` is system-managed in the same way (it records the in-memory working tree a revision was finalized from); never set it yourself — a full draft that carries it has the key overwritten by the harness.
- Corpora and evidence come only from this side's trace/eval (the opponent's hand and decision tree are neither visible nor queryable).

## Merge feedback

After each patch is merged you receive: the merged shape (rule count/coverage) + **static replay verification** (a hit-matrix diff over all decision points from the previous round: fallback-rate change, per-rule hit-surface change, hit-migration samples) + **per-op assertions** (whether the rule you revised no longer matches at its blunder points / has moved into fallback). Use this to decide whether to add or withdraw — a local revision changes the hit surface of every rule after it, so look at the diff before continuing.

## Finalize

```json
{"action": "final"}
```

In patch mode `final` uses the plan merged from the accumulated patches, so `revisedPlan` is never required in this mode. **Minimal shape** (also for an exact-package close): `{"action":"final","result":{"predictionPostmortem":"...","ruleVerdicts":[...]}}` — no `revisedPlan`, no `revisedPredictions`. If the output is cut short by exactly the missing final `}` of this final command, the harness appends the missing `}` (only for this shape) and then re-runs the full schema, scoped-coverage and exact-lock checks; nothing else is repaired (non-final objects, trailing prose, unclosed arrays/strings and extra braces are still rejected). Use a completely bare `{"action":"final"}` only when every in-scope rule already has a verdict from patches. Otherwise submit `{"action":"final","result":{"predictionPostmortem":"...","ruleVerdicts":[...],"revisedPredictions":{...}}}` without `revisedPlan`: this keeps the accumulated tree and supplies only the remaining scoped verdicts. The scope is changed rules + evidence-involved rules + zero-hit warnings + rules you explicitly review; uninvolved rules are `not-reviewed` and need no bulk keep verdicts. Missing `predictionPostmortem` gets rejected. `final` then passes the closing verification (replay diff + assertion summary); if it fails you get the report back and may `final` again to force it through once you are sure.

If you have already submitted patches and then submit a **full** draft/final (carrying a complete `result`): that draft wholesale overwrites the merged patch results (patch revisions not folded into this draft are lost), and the harness rejects it once to ask for confirmation — to confirm the overwrite, add `"overwritePatches": true` at the top level of `result` and resubmit; if you want to keep the patch results, keep revising with the patch command, or fold the merged content into the full draft before confirming the overwrite.

## Route switch: the switch_route command (**only available when the first round injected the "# Alternative routes" section**; otherwise it is rejected as a protocol error)

The patch protocol changes existing rules and the opening sections, but it cannot graft a **candidate tree** — when the evidence shows that **the route itself was chosen wrong** (not a rule mapping error) and a candidate in the "# Alternative routes" section is the better route, use `switch_route` to perform a **unit-level graft** from that candidate tree:

```json
{"action": "switch_route", "candidateIndex": 1, "units": ["opening"], "reason": "cite concrete evidence / route argument", "falsifiableClaim": "after switching the opening, the fallback rate should drop and coverage should not regress"}
```

- `candidateIndex`: the candidate index in the alternate-route section, which **must not be the one already adopted in this run** (chosenIndex).
- `units`: GamePlanV1 structural units, **1–2 per switch and ≤2 accumulated per run**:
  - `"opening"` = the three opening sections as a whole (chooseActive/mulligan/reroll);
  - `"fallback"` = the fallback policy;
  - `"rules"` = the whole global rule chain (priorities kept from the candidate);
  - `"phase:<phaseId>"` = that phase's whole chain (when + rules); the phaseId must exist in the **candidate tree**, and if the working tree lacks it, it is appended to the end of `phases`.
- `reason` and `falsifiableClaim` are required and non-empty (a route switch is a single-variable arm; the ablation pipeline verifies it); a `falsifiableClaim` example: "after switching to candidate 1's opening, the same-seed ladder of 20 games should show a lower fallback rate".
- Everything not listed in `units` keeps the current tree; the same unit (or a unit inside that candidate's adoptedUnits) must not be grafted twice.
- After the graft the harness returns: the validate result + static lint (including the card-face check) + a **static replay hit-matrix diff** (fallback rate / hit-surface change / migration samples, baseline = the working tree before the graft). If it fails, the whole command is rejected and the current tree is unchanged.
- Route switches and patches can alternate; a full draft/final overwrites the route-switch results (same patch-overwrite confirmation gate).

## Discipline

- Minimal change: a reflection round usually needs only 3–8 ops; keep is the default. Wholesale rewrite-style revision (rewriting most rules every round) breaks verified rules and causes metric rebound — it is a forbidden anti-pattern.
- The `plan_simulate` module (no id needed) can be requested at any time for the current plan's static replay matrix — look before you change when unsure about the impact.
@@COMPRESSION_PATCH_OPS@@

## portfolio mode (applies only with --portfolio; legacy single-tree mode ignores this section)

In two-layer portfolio mode the merge target is a set of **layered trees** (General + several Singles). Op targeting must be explicit down to the layer:

- **`ruleRef` of revise / remove must carry the layer prefix**: `general:global:5` / `single:hongniu:global:5` / `single:hongniu:phase:burst:20`. Old-format keys without a prefix (`global:5`) point at no layer and the whole op is rejected.
- **add / set_fallback / revise_opening / revise_budget / revise_values must carry a `layer` key**: `"layer": "general"` or `"layer": "single:hongniu"` (the label is non-empty and contains no `:`). Omitting it rejects the whole op. `revise_opening` rewrites the opening sections **of that layer's tree** (D2: opening decisions are evaluated layer by layer — the routed Single first, then General; a General-only group, and any opening decision the Single layer does not cover, therefore depends on General's opening, so revise General's sections with `"layer": "general"` when they are the wrong ones); `revise_budget` / `revise_values` likewise rewrite that layer tree's plan-level section.
- If `position.before/after` in an add carries a layer prefix, it must agree with the add's `layer`; without a prefix it is a reference inside that layer.

Valid example:

```json
{"action":"patch","ops":[
  {"op":"revise","ruleRef":"general:global:30","then":{"action_case":"switchActive","target":"opponent.active"},"reason":"cross-group common gap: both opponent groups hit this rule with high blunder"},
  {"op":"remove","ruleRef":"single:hongniu:phase:burst:20","reason":"this single dead rule: perRuleHits=0 and thenMiss=4"},
  {"op":"add","layer":"single:hongniu","scope":"global","when":[{"field":"dice.total","op":">=","value":6}],"then":{"action_case":"elementalTuning"},"reason":"hongniu specialization: tune to fill in when the opening dice are short"},
  {"op":"revise_opening","layer":"single:hongniu","section":"chooseActive","entries":[{"characterDefId":1306,"reason":"this opponent punishes the default starter in rounds 1-2"}],"reason":"hongniu specialization: the opening route, not the rule mapping, is the defect"},
  {"op":"set_fallback","layer":"general","policy":"conservative","reason":"keep the General fallback unchanged, just declare the layer explicitly"}
]}
```

Invalid example (will be rejected):

```json
{"action":"patch","ops":[
  {"op":"revise","ruleRef":"global:30","then":{"action_case":"declareEnd"},"reason":"missing layer prefix — points at no layer"},
  {"op":"add","scope":"global","then":{"action_case":"declareEnd"},"reason":"missing layer key"},
  {"op":"revise_opening","section":"chooseActive","entries":[],"reason":"missing layer key"},
  {"op":"set_fallback","policy":"declare_end","reason":"missing layer key"}
]}
```

For layer-routing discipline and D6 advice, see the "Two-layer portfolio revision discipline" chapter of the system prompt: General takes only cross-group common revisions (evidence in ≥2 groups), Single takes only that opponent's specialized revisions; a general key appearing in a single group risks overfitting; known dead rules in a Single are fixed as usual as an exception. Trees in a touched layer have their planId recomputed at closing; lineage is system-managed — `parentPlanId` points at that layer's **previously published** plan file (not at an in-memory working tree), and `derivedFromPlanId` records the in-memory working tree only when the revision went through intermediate merges. Untouched layer trees are kept as-is: their planId is not recomputed and their lineage is not rewritten.
