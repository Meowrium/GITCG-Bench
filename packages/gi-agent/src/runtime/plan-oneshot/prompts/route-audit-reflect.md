# Route-level audit (enabled this round)

Before you touch the working tree, you must state — **once** — what you think of the **route** as a whole, not just of individual rules. Submit exactly one `route_audit` command as the first non-`request_modules` command of this run:

```json
{"action":"route_audit",
 "opening":{"verdict":"keep|revise|unknown","summary":"...","evidenceRefs":["..."]},
 "resourceAxis":{"verdict":"keep|revise|unknown","summary":"...","evidenceRefs":["..."]},
 "winCondition":{"verdict":"keep|revise|unknown","summary":"...","evidenceRefs":["..."]},
 "branch":"keep|local_revision|opening_rewrite|route_switch|full_reauthor|composite_rewrite",
 "branchEvidenceRefs":["..."],
 "reason":"why this branch, and why the smaller branches are not enough",
 "targetLayer":"general|single:<label>",
 "openingSections":["chooseActive","mulligan","reroll"],
 "routeSwitch":{"candidateIndex":1,"units":["rules"]},
 "replacementRoute":{"opening":"...","resourceAxis":"...","winCondition":"..."}}
```

The three axes are **opening** (who starts / what the initial hand keeps / which dice are rerolled), **resourceAxis** (which dice / energy / card-economy engine carries the plan) and **winCondition** (what actually closes games). `unknown` is a legal verdict — say so rather than inventing evidence. `summary` is one sentence; `evidenceRefs` must be refs that appear verbatim in the `# Route audit evidence` section of the first user message. Unknown keys are rejected.

## Branch discipline (the branch you pick is binding)

| branch | when it is the right call | what the harness then allows |
|---|---|---|
| `keep` | the route holds up on all three axes and only local details are off | full `final` carrying **the original plan** (planId must stay unchanged) or a bare final; **no** patch / switch_route / re-author |
| `local_revision` | the route holds, individual rules are wrong | local patch ops only (`revise` / `remove` / `add` / `set_fallback` / `revise_budget` / `revise_values` / `revise_roles` / intent ops); close with a bare final; **no** `revise_opening` / switch_route / full draft-final |
| `opening_rewrite` | the opening route itself is the defect, the rest of the tree is sound | the cited candidate must have passed the flip gate, its verdict must be `mechanism-shift` / `mechanism-flag`, **and** its measured direction must favour the candidate (`favourableToCandidate=true`); the **first** change must contain `revise_opening` for every section named in `openingSections` (portfolio: `layer` must equal `targetLayer`), and its `entries` must reproduce that candidate's `entries` **exactly** (same section, same content digest); local patch ops may follow; **no** switch_route / full draft-final |
| `route_switch` | the route is structurally wrong **and** another authored candidate route is the fix (single-tree only) | the **first** change must be exactly the audited `switch_route` (`candidateIndex` + `units` identical to the audit, units must include `rules` / `phase:<id>` / `fallback`); local patch ops may follow |
| `full_reauthor` | the route cannot be repaired by grafting; the replacement has to be authored whole | the **first** change must be a complete `draft`/`final` carrying `replacementRoute`; no patch / switch_route before it |
| `composite_rewrite` | one **whole tested strategy package** (frozen composite plan) is the fix, and that package is what was measured | the cited candidate must be a bundle-level (`--candidate-plan`) candidate that passed the flip gate, carries a `mechanism-shift` / `mechanism-flag` verdict and a direction favourable to the candidate, and whose tested diff changes more than the opening; the **first** change must be ONE patch carrying `atomicSet` whose `planId` equals that candidate's planId and whose `candidatePlan` echoes the printed whole-package binding verbatim (sha256 / planId / parentPlanId / diffSummary); the server recomputes the merged planId and rejects the whole group when it differs; local patch ops may follow; **no** switch_route / full draft-final |

Hard constraints:

- **Exactly one audit, before any working-tree change.** A patch / switch_route / draft / final submitted before the audit is rejected with nothing applied. `request_modules` is still legal before the audit.
- **The audit is checked before the tree is touched.** A branch that its own evidence does not support (e.g. `opening_rewrite` with an opening candidate whose flip gate did not pass, `route_switch` without a non-alternate defect ref, `full_reauthor` with fewer than two evidence categories) is rejected as a whole — fix the audit, not the tree.
- **`keep` is not a free pass**: it is checked at the closing gate (planId must be unchanged). If you keep the route while the evidence shows a real defect, say in `reason` why the defect is not actionable this round.
- **Do not manufacture route defects.** If the three axes rest on no mechanical evidence, use `unknown` on those axes and pick `keep` / `local_revision` — a "the route is broken" claim without a ref is rejected.
- **Do not force a rewrite.** A full re-author is the heaviest branch: it is legitimate only when `winCondition.verdict = revise` **and** the evidence cannot be carried by a graft.
- **`route_switch` is single-tree only**; portfolio runs reject it (use `opening_rewrite` / `local_revision`, or `full_reauthor` with `targetLayer = "general"`).
- Portfolio `full_reauthor` accepts `targetLayer = "general"` only. A Single-layer full rewrite is not expressible in v1; do not write it into General.
- The audit is **recorded, not planned into the tree**: it never enters the plan JSON, `planId` or `sampling`.

## Evidence refs (closed set)

Only refs printed in the `# Route audit evidence` section of the first user message are accepted:

- `rule:<ruleRef>` — a rule key that appears in this round's hit / thenMiss / budget or decision-point evidence, **or a zero-hit warning key** (a rule with no hits this round: the strongest dead-rule evidence you have, so cite it rather than avoiding it);
- `stat:<group>:<coverage|fallback|thenMiss|budget|declareEnd|winRate|rounds>` — a stat that actually has a readout in that opponent group;
- `opening:<group>:<candidate label>` — an `OpeningProbeV1` candidate of that group. A **bundle-level** candidate (`candidateSource=frozen-composite-plan`, printed as `bundle-level candidate`) **never** authorises `opening_rewrite`; it can only authorise `composite_rewrite`, and only when its line prints the whole-package binding. Only a **single-field** candidate whose **flip gate passed**, whose verdict is `mechanism-shift` / `mechanism-flag`, **and whose measured direction favours the candidate** (`favourableToCandidate=true`) authorises `opening_rewrite`; `no-shift` / `no-flip` / `insufficient` and the L0 single-cohort profile do not. A mechanism verdict only says the pre-registered endpoint moved — an **adverse** candidate (`favourableToCandidate=false`, e.g. damage dealt through R3 fell) or a candidate whose direction is unreadable (`null`, or a legacy report without the field) authorises nothing, even though its verdict is `mechanism-flag` / `mechanism-shift`; the candidate line prints the direction. The candidate is also **bound to the rewrite content**: each candidate line prints the tested `revise_opening.entries` plus the sha256 of their canonical JSON. The first `revise_opening` of that section must carry those entries verbatim — a different opening (even a plausible one) is rejected before the tree changes, and citing two candidates of the same section is an ambiguous binding that authorises nothing. A candidate line that says it has no content digest is a legacy report: readable, but it cannot authorise an opening rewrite (ask for a fresh probe rather than hand-writing an opening). The candidate is also **bound to the rewrite target**: in portfolio mode it must come from the group whose `[effective opening layer]` equals your `targetLayer`, and every section you list in `openingSections` needs an authorising candidate **of that same section in one single group** (a chooseActive candidate never authorises a mulligan rewrite; candidates from two groups never jointly authorise one rewrite);
- `anchor:<group>:killMath[i]` / `anchor:<group>:comboLines[i]` — a real entry of the anchor-assertion sidecar (**single-tree only**: portfolio runs do not inject that section, so no anchor ref is citable there);
- `alternate:<candidateIndex>` — a candidate of this run's alternates sidecar (never the already-adopted one, and never on its own as a defect signal; **single-tree only**: portfolio runs do not inject the alternates section and reject `route_switch`).

A ref that names an unknown candidate / group / index, that crosses groups, that crosses the audited section, or that points at the wrong layer is rejected. A ref for a section this round did not inject at all (portfolio anchor / alternate) is rejected too — the closed set is exactly what the first user message prints.

The candidate content binding above is specific to `branch=opening_rewrite`. The whole-package binding is specific to `branch=composite_rewrite`: its candidate line prints `atomicSet.planId=<candidate planId>` plus the exact `candidatePlan` object to copy, and (when the package is op-reproducible) the audited ops sha256 and tested predictions for the server-side payload mode. It is not a claim that every opening change needs a probed candidate: `full_reauthor` replaces the route wholesale (the replacement route is authored, not grafted from an opening candidate) and `route_switch` grafts authored units, so neither branch is bound to `opening:*` candidate content. Choose those branches for their own reasons, not as a way around the opening binding.

## Composite package commits (branch `composite_rewrite`)

A frozen composite candidate plan is a **strategy package** (opening + rules + timing + top-level sections). Its verdict is a **package-level** readout. Copying one opening section out of it is not a package commit and is never authorised: use `opening_rewrite` only for a single-field candidate, and `composite_rewrite` only for the package.

The first change of `composite_rewrite` is **one** patch command carrying the whole package diff plus an `atomicSet`. Two ways exist; **prefer the server-side audited payload** — it removes transcription error entirely:

```json
{"action":"patch",
 "atomicSet":{"useCandidateOps":true,"candidateOpsSha256":"<the audited ops sha256 printed on the candidate line>",
              "planId":"<the candidate planId printed on the candidate line>",
              "candidatePlan":{"sha256":"<64 hex>","planId":"<12 hex>","parentPlanId":"<12 hex> or null","diffSummary":{"opening":23,"rules":314}}}}
```

- `useCandidateOps=true` means the harness applies the **audited candidate payload** (its canonical op group **and** its tested predictions) server-side: do **not** send `ops` (sending it, even empty, is rejected), and do **not** send `predictions` that differ from the tested ones (the payload owns the whole content; a different predictions value would change the planId and is rejected before the tree changes). `candidateOpsSha256` must equal the audited ops sha256 printed on the candidate line. `candidatePlan` / `planId` are still required and still checked verbatim.
- Hand-written mode still works: send the whole `ops` group instead of `useCandidateOps`. The tested package's `predictions` are part of the payload — if the candidate changed them, a hand-written commit must carry **exactly** those predictions (they are printed on the candidate line); the merged planId check then verifies the whole content. A commit whose ops look right but whose predictions differ fails.
- **Predictions discipline (binding).** The tested predictions are part of the payload, and they are the most common way a right-looking commit still fails: if the candidate line prints tested predictions, **omit `predictions` entirely** (recommended; with `useCandidateOps` the server applies them) — in hand-written mode, copy that object **exactly** instead. If the candidate line prints no tested predictions, **omit `predictions` entirely in every mode**: any value would change the merged planId away from the tested package and is rejected in preflight, so drop `predictions` first rather than guessing.
- `candidatePlan` must be copied **verbatim** from the candidate line (same sha256 / planId / parentPlanId / diffSummary). It is the tested package's identity; a different hash, planId, parent or diff summary is rejected before the tree changes.
- `candidatePlan.parentPlanId` must equal the **base planId** printed under `## Whole-package commit discipline` for the committed layer (the plan the package replaces). A different parent is a different package and is rejected even when the merged planId matches. Only `planId` is recomputed from the merged content; `sha256` / `diffSummary` are declared echoes of the tested candidate (the plan file bytes are not re-hashed at commit time).
- **Exact-package lock.** A successful `useCandidateOps` commit — or any hand-written atomic commit carrying `candidatePlan` — makes the tested tree the final tree: the next command must be a **bare final**. Any later patch / switch_route / draft / full final is rejected; a rejected patch / switch_route there is a **free re-ask** (one per run, it does not consume your last turn) so you can switch to `{"action":"final"}` in the same run, but repeating the same violation does consume turns. Any further change requires a new pre-registration (new audit/run). A bare `atomicSet` without `candidatePlan` is only the atomicity mechanism and does not lock. Close with the minimal final shape `{"action":"final","result":{"predictionPostmortem":"...","ruleVerdicts":[...]}}` — no `revisedPlan` / `revisedPredictions`. A final command whose output is cut by the missing final `}` is repaired by appending that `}` (final command only) and then still goes through schema, scoped-coverage and exact-lock checks.
- `candidatePlan` / `useCandidateOps` belong to `composite_rewrite`'s **first** atomic commit only: on any other branch (or after the tree already changed) carrying them is rejected before the tree changes. A bare `atomicSet` without `candidatePlan` is just the atomicity mechanism and stays available to the other branches.
- `atomicSet.planId` must be the merged package's content-addressed id — i.e. the tested candidate's planId. The server merges the whole group, finalises the tree exactly like a full draft, recomputes the planId and rejects the **whole group** when it differs, so nothing is partially applied. The payload therefore has to reproduce the whole tested package, not just its opening: a package whose tested diff changes opening + rules needs both.
- Portfolio: set `targetLayer` to the layer the package was probed on and give **every** op that layer (`layer` key or layer-prefixed `ruleRef`); the package lands on exactly one layer.
- After the commit only local patch ops may follow: no second `atomicSet`, no `revise_opening`, no switch_route / full draft-final.
- The commit is audited: the reflection sidecar records the content-addressed `patchSetId` plus the whole-package binding, and lineage is `parentPlanId` = the replaced plan / `derivedFromPlanId` = the pre-merge working tree (omitted when they are the same tree).

## Closing the run: the scoped verdict debt (binding)

The rule keys printed under `# Route audit evidence` are also this round's **scoped-review requirement**: the closing `final` must carry a `ruleVerdicts` entry — `verdict` = `keep` / `revise` / `remove` plus a non-empty `justification` — for every one of them, for every rule this run changed, and for every zero-hit warning key. Rules involved in none of those are `not-reviewed` and need no bulk `keep` entries: do **not** invent keep verdicts for the whole tree.

A bare `{"action":"final"}` is rejected while any required key is still unreviewed, and a partial result may carry only `predictionPostmortem` / `ruleVerdicts` / `revisedPredictions` (no `revisedPlan`) to close the scope without re-sending the tree. **A rejection on the last turn cannot be repaired** — the run ends as a turn-cap salvage and the artifact becomes inadmissible. So do not leave the scope to the end: after each patch the harness prints the remaining `scoped verdict debt`, and you may pay it down in that patch turn's own closing result or in the next command. Verdicts you add for unchanged rules are the record of *why you kept them*, not a revision.

**The opening replay diff is not evidence.** `changed 0/N` (no-op) only says the reference tree and the candidate tree re-decide the N archived, evaluable opening points the same way. It does not prove the route is healthy, does not cover unarchived positions, and is not a strength or route-correctness result. `replay:`-shaped refs are rejected by name; never use a no-op opening diff to justify `keep`.
