# `when` field in-depth manual (field_reference module)

Per-field types, semantics and usable examples. The base closed set is in the system prompt's GamePlanV1 spec; this manual adds **writing details and common mistakes**.

## Process fields

- `round` (number): round number, starting at 1. Use it to segment early/mid/late: `round <= 2` opening, `round >= 4` mid-to-late.
- `actionsTakenThisTurn` (number): number of actions your side has already taken in the **current turn** (including the current decision, starting at 1).
  - **What "turn" means (scope trap — read this before writing any counter gate)**: a turn is **one continuous action window of your side**, not the round. The engine resets this counter (and every other turn-scoped field listed below) as soon as the turn key `round:currentTurn` changes — which happens **the moment the turn passes to the opponent** (and again when it comes back), plus at every round change. Consequences:
    - two of your decisions separated by even a single opponent action do **not** share the counter — it is back to 1;
    - `actionsTakenThisTurn == 1` ("first action") therefore becomes true **again after every opponent action**, not once per round; `>= 2` class conditions only ever hold inside one uninterrupted window (typically a fast-action chain: tuning → skill);
    - nothing here survives into the next round.
  - **If the fact must survive the opponent's action or the round, do not use these fields.** Use `plan.flag.*` (written by `"sets"`, match-scope, persists to the end of the game), or an observable board fact the engine itself keeps (e.g. `self.summons.has.<defId> == true`, `self.active.hasStatus.<defId> == true`, `self.active.equipped.<tag> == true`, `self.active.satied == false`). Guards like "we already did X this round, so skip it" are **dead** when written with this field.
  - ⚠️ Some summaries (including the closed-set line in the system prompt's schema section) call these fields "this round"; that shorthand is wrong and has produced exactly that class of dead guard. The authoritative scope is the one stated here.
- `phase` (string): phaseId of the currently effective phase, `"none"` when no phase matches. You can write `phase == "none"` as a fallback scenario for "not in any phase".
- `turn` (number): **the current actor's index (0/1); at action-decision time it always equals your own side's index and carries no information**. Do not use it as a condition.
- `self.side` (0 | 1): the **physical seat this plan is piloting** for the whole game. It never changes, and it is not derived from the seed, the game index, or who moves first. Use it only to express genuinely seat-conditional play.
  - **Do not try to reconstruct "first player" from the seed.** The engine currently makes seat 0 move first, but that is an engine fact of this version, not a plan-level rule; write `self.firstMoverThisRound` instead when you mean the round's first mover.
- `self.firstMoverThisRound` (boolean): **true when our side is the first mover of the current round's action phase** (i.e. the round started with our action window). It is a snapshot taken once at round start, so later action-window switches, fast actions and declaring end do **not** change it; a first mover who skips actions still reads true.
  - It is **not** "whose turn it is now" (that is `turn`, which carries no information), not "who declared end first", and not "who won the previous round".
  - It is **undefined** in three cases: the opening round (round 0: chooseActive / switchHands / rerollDice have no round first mover), when the harness first observes a round after its start and holds no snapshot, and in **static replay** (archived decision points carry no round-start snapshot). Every condition that references it is then **false** — including `== false` and `!= true`; other members of an `anyOf` still evaluate independently. Absence means "not evaluable", so do not write a rule whose only discriminator is this field and then read its zero matches as "the rule is wrong".
  - **Evaluation requirement**: a plan that references either seat field must be evaluated with `seatPairs: true` **and** `alternateFirstPlayer: true` (the same raw seed is played from both seats); otherwise the batch is rejected before any game runs, because seat effects would otherwise be confounded with seed parity.
- **Non-action decision faces see a different process picture** (added with the `opening.mulligan[].when` and `selectCard[]` rule faces): `when` written on those faces is evaluated at *that* decision point instead of at an action decision, so —
  - at the **initial switch** (`opening.mulligan`) `round` is **`0`** (the round counter only starts at 1 for the first action round): write `round <= 0` (or omit the gate) when you mean "at the opening" and `round >= 1` when you mean "after it";
  - `phase` reads `"none"` on the `mulligan` and `selectCard` faces (the effective phase id is only filled in at action decision points);
  - every board/hand field is the live state at that moment — `hand.count` / `hand.hasCard.<defId>` / `hand.countWithTag.<tag>` are usable in a mulligan gate, and `dice.*` / `self.*` / `opponent.*` / `opp.threat.*` in a `selectCard` gate;
  - **`opening.mulligan` runs for the initial switch only**: mid-game `switchHands` effects (e.g. card 331804) never consult it, so it cannot be used to steer mid-game hand swapping.
- Opponent tempo facts (the opponent's dice faces and hand contents are invisible; counts and flags are visible): `opponent.declaredEnd == true` means the opponent has declared end — all remaining actions this round are yours, so stop hesitating about slow actions; `opponent.dice.total` is the opponent's remaining dice count (0-1 = safe window, you can afford a slow setup action); `opponent.hand.count` is only a rough reference.
- `self.canActAgainThisTurn` (boolean, **derived lower bound**): answers "is my action window this round still open after this play" — **true** only when neither side has declared end **and** your dice pool still holds at least one die. It deliberately does **not** encode whether the candidate you are about to choose is a fast or slow action (that differs per candidate at the same decision point, so a single boolean cannot carry it). Read `true` as "the round is still open and I can still pay for something", `false` as "either the round is closing or I am out of dice". Use it to gate **setup / slow payoff** rules you would otherwise fire into a closing round (pair it with the concrete cost check, e.g. `dice.geo+omni >= 3`); never read it as proof that a particular card will still resolve.

## Character fields

- `self.active.hp / energy / maxEnergy / maxHealth` (number): the active character's current HP / energy / energy cap / **HP cap**. `maxHealth` is the character's maximum HP (10 for most characters, 11/12 for the tanky ones — see the deck detail), so a danger gate can be written against the cap instead of a hardcoded absolute: `self.active.hp <= 6` means different things on a 10-HP and a 12-HP character, whereas `self.active.maxHealth >= 11` together with the HP gate identifies "the tanky slot is getting low".
- `self.active.aura` (string): the active character's elemental aura, values `none/cryo/hydro/pyro/electro/dendro/cryo_dendro`. Example: `opponent.active.aura == "none"` → apply an element to trigger a reaction.
- `self.characters.<defId>.aura / opponent.characters.<defId>.aura` (string): the elemental aura of a **benched (non-active) character** — the key field for predicting reactions after a switch. Example: before switching in an electro character to trigger overloaded, first check `self.characters.1403.aura != "none"` (that character already carries an aura and can trigger a reaction immediately on switch-in); if an opponent benched character has full energy and a pyro aura, a switch may enable melt — compare `opponent.characters.1104.aura == "pyro"` when planning defensive rotations.
- `self.active.defId` (number): the active character's defId. "The active character is Itto" is `self.active.defId == 1605`.
- `self.active.element` (string): the active character's element.
- `self.active.alive` (boolean): **write `== true`**; `alive >= 1` is always false (type mismatch).
- `self.characters.<defId>.hp / energy / maxEnergy / maxHealth / alive / satied`: a specific character (defId must be in your own deck list, otherwise it is a dead rule). Commonly used for switch conditions: `self.characters.1602.alive == true`. **satied (饱腹) = that character has already eaten food this round** (an engine `oneDuration` status that disappears at the end of the round); the `when` of a food rule must include the target character's `satied == false`, otherwise the whole chain thenMisses once that character is full — such a thenMiss is not noise, it is a real dead rule caused by a missing condition.
- `opponent.active.* / opponent.characters.<defId>.*`: same as above (the defId must be in the opponent's deck list; in unknown-deck arms do not write opponent character conditions).
- `self.aliveCount / opponent.aliveCount` (number): number of surviving characters.

## Resource fields

- `dice.total` (number): total remaining dice. **Valid only for uncolored costs** (`无色` = any die can pay). It does **not** work for same-color costs (`同色`: any element, but all dice must be the same element) — the engine requires a true same-element payment, so `dice.total >= n` on a 3-same-color card thenMisses systematically. For a same-color cost of n, write **one rule per element you might actually pay with**, each using `dice.<element>+omni >= n` (e.g. `dice.geo+omni >= 3` and `dice.pyro+omni >= 3` in a geo/pyro deck; the `+omni` term already covers omni dice); never collapse them into `dice.total >= n`.
- `dice.<element>+omni` (number, e.g. `dice.geo+omni`): the **total** of that element's dice and omni dice — this is the **standard field for elemental costs**: a 3-geo-cost skill is `{"field": "dice.geo+omni", "op": ">=", "value": 3}`, expressing "paying ability after omni substitution" precisely, with no configuration left out (the earlier AND split "geo>=2 and omni>=1" missed the all-omni direct payment case geo=0/omni>=3). **Conditions still do not support arbitrary arithmetic**: `dice.geo+dice.omni` (adding two complete fields) and other self-invented expressions remain illegal; the only legal form is the built-in `dice.<element>+omni`. Using `dice.total` to judge an elemental cost is the number-one source of thenMiss dead rules.
- `dice.omni` (number): number of omni dice.
- `dice.<element>` (number): cryo/hydro/pyro/electro/anemo/geo/dendro. **No `self.` prefix**; element names are lowercase English (`dice.ice` is illegal — the cryo element is spelled `dice.cryo`; `dice.geo` and the other lowercase element names are legal).
- `hand.count` (number), `hand.hasCard.<card defId>` (boolean), `hand.countWithTag.<tag>` (number).
  - `hand.countCard.<card defId>` (number): exact copies of that card in your current hand (0 / 1 / 2 in an ordinary deck). This is a current-hand read, not a play-history counter; use it for duplicate-safe tuning and discard protection.
  - **tag vocabulary**: a tag must be the English tag token exactly as listed in the deck detail / `card_detail` (matching is case-insensitive; this field's pattern only accepts `[a-z_]+`, so write the all-lowercase form). Legal card tags: `food`, `weapon`, `sword`, `claymore`, `pole`, `catalyst`, `bow`, `artifact`, `talent`, `technique`, `ally`, `place`, `item`, `blessing`, `adventurespot`, `legend`, `resonance`, `action`, `abyss`, `shield`, `barrier`. The same vocabulary applies to `then.card_tag`, `then.require_tag` and the mulligan `cardTag`. Chinese or invented tag names never match — when unsure, use `hand.hasCard.<defId>` instead.
- `opp.hand.hasCardP.<card defId>` (0–1 probability): hypergeometric estimate that the opponent's hand **currently** holds ≥1 copy of that card, P = 1 − C(U−k,h)/C(U,h). k = copies of that card in the opponent's deck list (**pre-game open-deck information, not omniscience**), h = the opponent's hand size, U = h + the opponent's remaining deck. **Accuracy boundary**: it does not track cards the opponent has already played/discarded, k is always the deck-list count → it systematically overestimates as the game progresses; use it as an upper bound. (**The reveal-tracking upgrade of this field is `opp.estimate.holdP.<defId>` — prefer it whenever the opponent deck list is injected.**) Typical use: estimate the probability that the opponent holds a damage-boost card (仙跳墙/火共鸣) to tune defensive thresholds, starting from `>= 0.5`; in environments where the opponent deck list is not injected this field is always undefined (the condition is always false), so do not make it your only line of defense.

## Opponent hand estimate fields (opp.estimate.*, hidden-information estimate)

Derived from the opponent's **open deck list** plus **in-game reveal tracking**: every card the opponent publicly plays from hand (events/food resolved, equipment/supports placed on the board) is subtracted copy-by-copy from the deck list. **Semantic discipline**: this is still an estimate — elemental-tuning discards, overflow discards and mulligan tosses are physically invisible (the engine hides their identities), so "remaining" counts err toward "the opponent may still hold it". When the opponent deck list is not injected (unknown-deck arms, static replay), every `opp.estimate.*` field is undefined and the condition is always false.

- `opp.estimate.remaining.<category>` (number, category ∈ `event|equipment|support|food|resonance`): cards of that category remaining in the **unseen pool** (opponent hand + deck), computed exactly from the deck list minus publicly revealed copies — NOT a hardcoded archetype ratio. Typical use: `opp.estimate.remaining.resonance == 0` means the opponent literally cannot have resonance dice left (all copies revealed, or the deck never had any).
- `opp.estimate.response.<bucket>` (0–1 probability, bucket ∈ `heal|diceFix|swap|burst`): probability that the opponent's hand holds ≥1 key response card of that class — per-card hypergeometric P over the **intersection of the global response set and the opponent's remaining deck copies**, max within the bucket. Buckets are `heal` (heal-now cards), `diceFix` (dice fix/generation), `swap` (fast/ tempo switches), `burst` (instant energy recharge). A bucket reads 0 when the opponent's deck carries no such card or all copies are revealed — a true zero, not "unknown". Typical use: `opp.estimate.response.burst >= 0.3` before committing a setup turn that dies to a sudden burst; `opp.estimate.response.swap >= 0.5` before relying on "the opponent stays on this character".
- `opp.estimate.holdP.<card defId>` (0–1 probability): reveal-tracking upgrade of `opp.hand.hasCardP.<defId>` — k is the card's **remaining** copies (deck-list count minus publicly revealed), so the estimate tightens as the game progresses instead of overestimating.
- `opp.estimate.revealed` (number): how many deck-list card copies the opponent has publicly revealed so far (a game-progress indicator).
- `opp.estimate.unseen` (number): size of the unseen pool = opponent hand count + remaining deck count.

```json
{ "priority": 8, "when": [
    { "field": "opp.threat.lethal", "op": "==", "value": true },
    { "field": "opp.estimate.response.swap", "op": ">=", "value": 0.5 }
  ],
  "then": { "action_case": "switchActive", "target": "1602" },
  "reason": " lethal upper bound AND the opponent is likely holding a quick-swap response → dodge onto 1602 instead of gambling that they stay put." }
```


## Board fields

- `self.summons.count / opponent.summons.count / self.supports.count / opponent.supports.count` (number).

## Threat fields (opp.threat.*, opponent-turn prediction)

Derived from player-visible information + the static skill table + a dice-distribution prior. **Semantic discipline: these are upper bounds / probability estimates, not preview-level precision** — the opponent's hand contents (damage boosters, resonance dice, quick switches) are invisible to the threat fields, so the `opp.threat.*` damage bounds never include them; use the bounds as conservative upper bounds in defensive rules and do not rely on them in offensive rules. **But "invisible to the bound" does not mean "unusable": the `opp.estimate.*` group (see "Opponent hand estimate fields" above) gives probability-gated readouts of exactly those hidden cards** — e.g. when `opp.threat.lethal == false` but the opponent's active is burst-charged and `opp.estimate.response.burst >= 0.3` (or `opp.estimate.holdP.<a specific booster defId>` is high), a defensive rule can still dodge or pre-heal. Use threat bounds for the hard safety net, and estimate probabilities for the graded middle ground that the bounds structurally miss. **Two fields fuse the two families for you**: `opp.threat.lethalPPost` / `opp.threat.burstPPost` (see below) already carry the hand posterior as a leg, so a single field can gate a hand-aware defensive trigger when the opponent deck list is injected.

**Visible damage-boost sources are included in the damage bound** (2026-09-19 P1-6): supports / combat statuses / the attached entities of the opponent's surviving characters (e.g. 116 Dendro Core +2, 117 Catalyzing Field +1, damage-adding weapons and statuses) each raise the bound by their card-face `.increaseDamage(N)` literal. The rule is deliberately **opposite** to the cost-side treatment: conditional sources (usage counters, visible variable pools, per-round limits) are **still counted**, because under-reporting the opponent's damage is the dangerous direction and the bound must stay an upper bound. So `maxDamage` / `maxDamageAfterSwitch` / `maxDamageWithinActions.<N>` / `lethal` / `lethalP` all rise accordingly (`lethal` only becomes more likely true; `lethalPPost` rises too, via its damage leg); `burstReady` / `burstP` are payment-side and unaffected. Non-literal boosts (`.increaseDamage(<variable>)`) are statically unavailable and stay out of the bound, as do hidden hand boosters and "damage taken +N" effects sitting on your own characters — the bound still underestimates in those cases.

- `opp.threat.maxDamage` (number): upper bound of the opponent active character's "maximum damage in one action". Across all skills payable within their dice count (assuming all dice faces are usable; burst additionally requires full energy), take the maximum of base damage + reaction bonus (opponent skill element × our active character's aura) + the visible damage-boost sources on the opponent's board (see above). All added-damage segments are included (the bound includes conditional bonuses and may overestimate).
- `opp.threat.lethal` (boolean): `maxDamage ≥ our active HP + visible shields` (only entities exposing a `shield` variable are counted: character entities + combat statuses; damage-reduction statuses are not). **Write "if the opponent can kill me in one action, switch" directly with it; do not hardcode the kill line as hp <= some number**.
- `opp.threat.lethalP` (0–1 probability): estimate of the **actual probability** of a one-action kill — for each skill, check "damage + reaction bonus ≥ our active HP + visible shields", and take the maximum dice-payment probability among the qualifying skills (same binomial treatment as burstP); 0 if no skill qualifies, unknown if damage data is unavailable. **lethal is the upper bound (for the defensive safety net), lethalP is the probability (for the primary defensive trigger, start from `>= 0.5`); rules whose upper bound over-reports should be rewritten as lethalP thresholds, or lethal plus a lower self HP gate**.
- `opp.threat.burstReady` (boolean): the opponent active character has full energy and enough remaining dice for the burst cost.
- `opp.threat.burstP` (0–1 probability): binomial estimate that the opponent "can actually pay the burst cost" given hidden dice faces (remaining dice treated as independent uniform; same-color/uncolored costs only enter the total-dice gate). Always 0 when energy is not full or dice are insufficient. Risk appetite is yours: conservative `>= 0.5`, aggressive `>= 0.2`.
- `opp.threat.maxDamageAfterSwitch` (number): upper bound of the opponent's "switch (1 die) + skill" two-action damage, taking the maximum across all surviving benched characters. When a benched character is highly threatening (full-energy burst / high-damage elemental skill), this has more warning value than maxDamage.
- `opp.threat.maxDamageWithinActions.<N>` (number, N ∈ 1..3): the same upper bound counted over **N opponent actions** = (N−1) switches (1 die each, slow action) + 1 skill. `N=1` is byte-for-byte `maxDamage`, `N=2` is byte-for-byte `maxDamageAfterSwitch` (both are the same computation), and `N=3` is the useful new reading: after two switches the landing slot is unconstrained, so **every surviving character — including the current active — is a candidate actor** (an active character's high-damage burst that `maxDamageAfterSwitch` structurally cannot see becomes reachable). Each switch is charged 1 die out of the budget, and energy is read per candidate character. Use `>= N` thresholds where a single-action bound under-reports a two-step kill: e.g. `{"field": "opp.threat.maxDamageWithinActions.3", "op": ">=", "value": 8}`. Same three disciplines as the family below: upper bound only (all dice faces assumed usable + visible damage boosts counted per instance), **`false` / `0` is not a hard disproof** (hidden hand boosters, invisible cost reductions and the next round's fresh reroll are still outside the bound), and it is an estimate, never preview-level precision. N outside 1..3 is rejected by the validator as an unknown field.
- `opp.threat.lethalPPost` / `opp.threat.burstPPost` (0–1 probability, **posterior legs**): the static payment probabilities above fused with the `opp.estimate.*` hand posterior (see "Opponent hand estimate fields" above). Two legs: (1) **payment leg** — `pay ⊕ P(hand holds a dice-fix/generation card)` = `pay + (1−pay)·opp.estimate.response.diceFix`, i.e. the static dice-face tail is raised by the chance that the opponent holds a card that rescues a failed roll; (2) **damage leg** (lethalPPost only) — a skill that falls short of the kill line under static damage, but reaches it once the opponent's **hand damage-boost cards** (their deck list ∩ card-face `.increaseDamage(N)` literals, per damage instance) are counted, enters the pool weighted by the posterior probability of holding such a card. **Three disciplines**: ① these are still estimates — `0` is **not** a hard disproof, only positive values may be trusted (hidden hand contents and hidden dice faces); ② the fusion only ever **raises** the reading (`Post >= static`) — the static fields are documented downward-biased estimates (invisible hand cost reductions / action-level deducts are not modeled), so the posterior pulls them back toward the upper-bound side; a product would push the reading into the least trustworthy region and is deliberately not used; ③ the energy / total-dice **hard gates are not lifted** by the posterior, and when the posterior is unavailable (opponent deck list not injected, static replay of an old corpus) both fields **fall back to exactly the static value** — write the static fields when you want the reproducible deck-independent reading, and the `*Post` fields when the opponent deck list is known and you want the hand-aware trigger (e.g. `lethalPPost >= 0.5` as the primary defensive trigger instead of `lethalP >= 0.5`).

Data basis: damage values are statically parsed from the current version's @gi-tcg/data source; games pinned to an older version may differ in values (the upper-bound nature is unchanged). When data is unavailable the field evaluates to "unknown" and the condition is always false — threat rules must always have a lower-priority non-threat fallback to take over.

```json
{ "priority": 8, "when": [
    { "field": "opp.threat.lethal", "op": "==", "value": true },
    { "field": "self.characters.1602.alive", "op": "==", "value": true },
    { "field": "self.active.defId", "op": "!=", "value": 1602 }
  ],
  "then": { "action_case": "switchActive", "target": 1602 },
  "reason": "opponent can kill our active in one action (threat.lethal upper bound) and Noelle is alive: switch to the high-HP slot to absorb the hit" }
```

```json
{ "priority": 9, "when": [
    { "field": "opp.threat.burstP", "op": ">=", "value": 0.5 },
    { "field": "self.active.hp", "op": "<=", "value": 7 },
    { "field": "self.active.satied", "op": "==", "value": false }
  ],
  "then": { "action_case": "playCard", "card_def_id": 333007, "target": 1602 },
  "reason": "opponent can probably pay for a burst (burstP≥0.5) and our active is in danger: eat food early to raise HP (anti-burst; satied==false prevents the satiated thenMiss; defId form is illustrative)" }
```

## Dynamic references

- `value` may be a `"$<field>"` reference to another field in the same position: `self.active.energy >= "$self.active.maxEnergy"` means "energy is full". This is the only way to write "energy full" (maxEnergy differs per character).

## Example rules (shape reference; replace defIds with your own deck's; every card class should have an answer to "when do I play it")

```json
{ "priority": 5, "when": [
    { "field": "self.active.energy", "op": ">=", "value": "$self.active.maxEnergy" },
    { "field": "dice.geo+omni", "op": ">=", "value": 3 }
  ],
  "then": { "action_case": "useSkill", "skill_type": "burst" },
  "reason": "burst when energy is full and geo+omni can pay 3 (dice.geo+omni is the standard field for elemental costs; all-omni direct payment is not missed)" }
```

```json
{ "priority": 6, "when": [
    { "field": "dice.dendro+omni", "op": ">=", "value": 5 }
  ],
  "then": { "action_case": "useSkill", "skill_type": "elemental_skill", "skill_def_id": 17033 },
  "reason": "the character has two elemental skills (17032 3草 / 17033 5草): skill_def_id names the exact one (#17033, 所闻遍计·真如); without it the rule would match either variant" }
```

```json
{ "priority": 10, "when": [
    { "field": "self.active.hp", "op": "<=", "value": 3 },
    { "field": "self.characters.1602.alive", "op": "==", "value": true }
  ],
  "then": { "action_case": "switchActive", "target": 1602 },
  "reason": "low HP and a surviving shield slot: switch (target takes the numeric character defId from the deck list)" }
```

```json
{ "priority": 30, "when": [
    { "field": "round", "op": "<=", "value": 2 },
    { "field": "hand.hasCard.322001", "op": "==", "value": true },
    { "field": "dice.geo+omni", "op": ">=", "value": 3 }
  ],
  "then": { "action_case": "playCard", "card_def_id": 322001 },
  "reason": "set up a support in the first two rounds (Paimon 3 same-color: +2 omni dice ×2 at action-phase start, 3 dice invested for 4 dice) — support/draw economic investment is independent of the opponent profile and should exist in any matchup. Same-color 3 cost: write one rule per element you may pay with (e.g. dice.pyro+omni >= 3 as a sibling rule), never dice.total" }
```

```json
{ "priority": 25, "when": [
    { "field": "hand.hasCard.312010", "op": "==", "value": true },
    { "field": "dice.geo+omni", "op": ">=", "value": 3 }
  ],
  "then": { "action_case": "playCard", "card_def_id": 312010, "target": 1602 },
  "reason": "have the equipment (千岩牢固, 3 same-color) and enough dice: attach it to the main character (the numeric target = which character receives the equipment, which must satisfy that equipment's restrictions — see the deck detail)" }
```

```json
{ "priority": 6, "when": [
    { "field": "hand.hasCard.333007", "op": "==", "value": true },
    { "field": "self.characters.1602.alive", "op": "==", "value": true },
    { "field": "self.characters.1602.satied", "op": "==", "value": false },
    { "field": "self.characters.1602.hp", "op": "<=", "value": 6 }
  ],
  "then": { "action_case": "playCard", "card_def_id": 333007, "target": 1602 },
  "reason": "Noelle at ≤6 HP, not yet satiated this round, and we hold a Mushroom Pizza (1-cost food): feed the heal (satied==false prevents the satiated cascade thenMiss; food is limited to 1 per character per round)" }
```

```json
{ "priority": 2, "when": [
    { "field": "opponent.active.hp", "op": "<=", "value": 6 },
    { "field": "self.active.energy", "op": ">=", "value": "$self.active.maxEnergy" },
    { "field": "dice.geo+omni", "op": ">=", "value": 3 }
  ],
  "then": { "action_case": "useSkill", "skill_type": "burst", "kills": true },
  "reason": "finisher: when the opponent active's HP ≤ burst damage + reaction/equipment bonuses (compute from the deck detail; the 6 here is illustrative) end it directly" }
```

```json
{ "priority": 12, "when": [
    { "field": "self.characters.1605.energy", "op": ">=", "value": "$self.characters.1605.maxEnergy" },
    { "field": "self.active.defId", "op": "!=", "value": 1605 },
    { "field": "self.characters.1605.alive", "op": "==", "value": true }
  ],
  "then": { "action_case": "switchActive", "target": 1605 },
  "reason": "offensive rotation: Itto has full energy and is benched — switch him in for a higher-value burst turn (switching is a slow action that gives away one action; only worth it when the incoming character's next action is more efficient)" }
```

```json
{ "priority": 50, "when": [
    { "field": "dice.geo", "op": "<=", "value": 1 },
    { "field": "dice.omni", "op": "<=", "value": 0 },
    { "field": "dice.total", "op": ">=", "value": 3 },
    { "field": "hand.count", "op": ">=", "value": 2 },
    { "field": "self.active.defId", "op": "==", "value": 1602 }
  ],
  "then": { "action_case": "elementalTuning" },
  "reason": "want the 3-geo elemental skill but geo+omni is short and the hand has spare cards: tune for a geo die (fast action, does not waste the turn). Note tuning cannot convert an omni die or a die that is already of the target element" }
```

The example above deliberately omits `discard` to show the shape of the `when`; the version you should actually write adds it, and gates on the **need** rather than on a count:

```json
{ "priority": 50, "when": [
    { "field": "dice.geo+omni", "op": "<=", "value": 2 },
    { "field": "dice.total", "op": ">=", "value": 3 },
    { "field": "hand.count", "op": ">=", "value": 3 },
    { "field": "self.active.defId", "op": "==", "value": 1602 }
  ],
  "then": { "action_case": "elementalTuning",
            "discard": { "forbid_def_ids": [1602], "duplicates_only": true, "prefer": [332004, "*"] } },
  "reason": "want the 3-geo elemental skill but geo+omni is short: tune for a geo die (fast action, does not waste the turn). discard: never burn the 1602 talent card, only a duplicate copy, preferring the cheap draw card. The gate is self-limiting: every tuning raises geo+omni by 1 and costs 1 card, so the rule stops firing on its own once the element is no longer short" }
```

**Elemental tuning has NO per-turn or per-round limit — never add a quota gate.** It is a fast action: you may tune repeatedly in the same action window, and each use costs 1 hand card while converting 1 die into the active character's element (the total dice count is unchanged). Repeating it is exactly how you pay for a 3-element skill when your dice are the wrong colours. So do **not** write `plan.turnFlag.<x> == false` + `setsTurn` on a tuning rule (a self-latch that caps how often you tune), and do **not** write `self.lastActionCase != "elementalTuning"` (the same cap, and it does not even hold — any intervening action resets that field, so the rule fires again anyway). Both are reported by the linter as `per-turn quota gate on elemental tuning`. What actually keeps repeated tuning safe is:
- gate on the **need**, which is self-limiting: `dice.<active element>+omni <= N` rises by 1 on every tuning and `hand.count >= M` falls by 1, so the condition closes itself as soon as (a) you can afford what you wanted or (b) you no longer have a card you are willing to burn;
- gate on the actual blocker (the element you are short of, the card you are about to play), not on a counter;
- use `discard` to say which cards may be burned — that is the guard against shredding a combo piece, not a cap on the number of tunings.

**Elemental tuning discards a card — say which one, or the engine picks.** Without a `discard` selector the runtime discards **the first card in hand order**, whatever your `reason` claims. `discard` is **per rule**, so each situation ranks differently: `allow_def_ids` / `allow_tags` = only these may be burned (union — any single hit is enough) · `forbid_def_ids` / `forbid_tags` = never burn these · `duplicates_only: true` = only burn a card you hold ≥2 copies of (the cheapest guard against eating a combo piece, and it gets stronger as you tune because the copy count drops) · `prefer` = burn order, `"*"` = "any other discardable card" (unlisted cards with no `"*"` rank last but stay discardable). The **die face** converted is still the engine's choice (the last die that is neither omni nor already the target element) — `discard` controls the card only.

Common dead-rule sources: ① referencing a defId not in the deck list; ② comparing a boolean field with a number; ③ a cost condition below the action's real cost (a 3-cost skill written as `dice.total >= 2`), or **an elemental cost written only as `dice.total` without the elemental composition** — "real cost" = the printed card-face cost **± any currently effective attachment / deduct effect** (hand attachments 201/202/206, or a reduction from a support/equipment/status): a gate below the card-face cost is only safe when the same `when` declares the reduction source, otherwise the linter still reports a suspected cost mistake; ④ a wrong number of digits in a `hand.hasCard` id; ⑤ **treating an expression as a field name** — the only legal built-in addition form is `dice.<element>+omni`, and self-invented expressions such as `dice.geo+dice.omni` remain illegal; ⑥ a Chinese or invented tag name in `hand.countWithTag.<tag>` — use the exact tag token listed in the deck detail, or switch to `hand.hasCard.<defId>` when unsure; ⑦ a food rule missing the target character's `satied == false` — once satiated the action is not executable and the whole chain thenMisses; ⑧ **reading an entity variable that is not the entity's exposed variable** — `self.summons.<defId>.var.<name>` / `self.supports.<defId>.var.<name>` resolve only the single visible variable each entity exposes (the last one declared in its definition), so any other name is always unknown ⇒ the whole `when` is false; when you are not sure which variable is exposed, gate on the entity's identity (`self.supports.has.<defId>` / `self.summons.has.<defId>`) instead of an unexposed counter; ⑨ **an `elementalTuning` rule with no `discard` selector** — the runtime burns hand slot 1 no matter what the reason says (the linter reports this, and also reports the case where your `discard` still allows a card your own tree depends on); ⑩ **a per-turn quota gate on elemental tuning** (`plan.turnFlag.<x> == false` latched by that same rule's `setsTurn`, or `self.lastActionCase != "elementalTuning"`) — there is no tuning limit to enforce, so the latch only stops you from fixing the dice a second time in the same window (the linter reports it); ⑪ **giving `self.canAfford` a card defId** — it takes a **skill** defId (`#<id>` from the deck-detail skill lines); and **gating a same-colour cost on `dice.<element>+omni >= n` when you intend to tune into it** — that field reads the dice you hold *now*, so pair the intent with `self.canAfford.<skill>.withinTunings.<K>` (or `dice.canReach.<element>Omni.withinTunings.<K>`) when the segment is supposed to survive its own setup.

## Sequence fields & plan flags

These fields exist to *sequence* rules: a setup rule records that something happened, and a payoff rule requires the record. They are also what makes disjunction (`anyOf`) usable without cloning a rule per element/card.

### Plan flags (written by a chosen rule, read as conditions)

- Writing: `"sets": ["<flag>", ...]` = **match-scope** (persists to the end of the game), `"setsTurn": ["<flag>", ...]` = **turn-scope** (cleared whenever the turn key changes — as soon as the turn passes to the opponent, and at every round change; same reset point as `actionsTakenThisTurn`, see its note above). Only allowed on `rules` entries (not on `opening` entries). `<flag>` must match `^[A-Za-z][A-Za-z0-9_]{0,31}$` (letters/digits/underscore, must start with a letter, ≤ 32 chars).
- Reading: `plan.flag.<flag>` / `plan.turnFlag.<flag>` (boolean, `false` when never set). Scope matters: a `sets` name is only visible through `plan.flag`, a `setsTurn` name only through `plan.turnFlag`.
- **The flags fire only when the rule is actually chosen** — its `when` must be fully true *and* its `then` must match a legal action at that decision point. A rule that only ever thenMisses (or a fallback decision) sets nothing, so a payoff rule can never be enabled by a setup rule that never runs. If no `when`-observable record of the setup exists, the payoff rule is dead — the engine will not open with the setup first just because the payoff has a lower priority number.
- Validation gives a **warning** (not an error) for a flag that no rule in the same plan sets; cross-layer flags (General ↔ Single in a portfolio) legitimately appear unset inside a single tree.

### Within-turn action history (turn-scoped — cleared whenever the turn passes to the opponent)

All the fields below share the scope of `actionsTakenThisTurn` (see its note): **one continuous action window of your side**, reset on every turn-key change — i.e. after the opponent acts, and at every round change. They are **not** per-round counters.

- `self.lastActionCase` (string): the action case you took most recently **in the current turn** — `useSkill` / `playCard` / `switchActive` / `declareEnd` / `elementalTuning`, or `"none"` on your first action of the turn. This is the field for "after I attacked, …" ordering **inside one window**; after the opponent acts it is back to `"none"`.
- `self.skillUsedThisTurn.normal_attack` / `.elemental_skill` / `.burst` (boolean): you already used a skill of that **type** in the current turn. The set is keyed by **skill type, not by skill definition id** — any `normal_attack` sets `.normal_attack` (so two different normal attacks of two different characters collapse into one flag), and a skill whose type cannot be resolved sets nothing. Use `skill_def_id` rules or an observable status if you need per-skill identity.
- `self.cardPlayedThisTurn.<card defId>` (boolean): you already played that card in the current turn (per-card defId, not per-tag).
- `self.diceSpentThisTurn` (number): how many dice you have **already spent** in the current turn — the quota readout behind the top-level `budget` segment. Counted per executed action as the dice the engine really removed from your pool (a reduced cost is counted at its real, reduced price; a `switchActive` the engine prices at 0 counts 0). **Elemental tuning counts 0**: the engine takes one die and returns one die of your active element, so your dice **count** is unchanged — a tuning's real price is a hand card, which is what `self.tuningsThisGame` / `hand.count` measure. Reading discipline: it is a **turn-scoped counter** (0 again at the start of each of your action windows — `plan.turnFlag.*` semantics, not the whole-game counters below), it never counts the action being chosen right now, and when a `budget.perTurn[].diceMax` reaches it the quota becomes a **hard gate** that filters out every candidate with a net cost above 0 (`declareEnd` and tuning survive). Write the condition yourself (`self.diceSpentThisTurn >= 3`) when only a *specific* rule should stand down after a spend — the `budget` segment is the form for "nothing that costs dice fires any more this turn".

### Whole-game counters (match-scoped — **not** cleared when the turn passes)

These three fields answer "how much of this has happened **in this whole match**", which no turn-scoped field can: they are counted from the first action to the current decision and they survive every turn change and every round change. Use them for history-dependent adaptation ("the opponent has already revealed two copies of their key event card, so stop feeding the board", "I have already cashed this payoff card twice — the third copy is the last one"), **not** for ordering inside one action window (that is what `self.lastActionCase` / `self.cardPlayedThisTurn.*` / `plan.turnFlag.*` are for).

- `self.cardPlayedThisGame.<card defId>` (number): how many times **you** have played that card so far this match (per-card defId, not per-tag; a card played as a fast action and then again in a later window counts twice). Counted when the play action is actually executed, so an effectless (208) play counts too.
- `self.tuningsThisGame` (number): how many `elementalTuning` actions **you** have executed this match. This is the counter that makes "I have burned N hand cards to fix my dice" expressible; remember tuning has no per-turn limit (see the tuning notes above), so this is a *readout*, never a quota — gate tuning on the need (`dice.<element>+omni <= N`, `hand.count >= M`), not on this counter.
- `opp.cardPlayedThisGame.<card defId>` (number): how many times the **opponent** has **publicly** played or discarded that card this match. Only *visible* information is counted, so this is a lower bound on their real plays: an event card played from hand (`played` / `played-no-effect`) and a publicly visible discard (hand-size / support / equipment replacement, target-of-support disposal) each count 1. Equipment / support cards (including talents attached through the equipment path) also count when they move from the hand to the board via `moveEntity` (`equip` / `createSupport`), once per card entity; later removal or replacement of that same entity does not count again. The opponent's **tuning** and hand-overflow discards are invisible to you (the engine redacts those card identities) and are therefore **not** counted, and neither is a card the opponent merely *drew* or a card moved from the deck or another non-hand area.
- **Reading discipline (all three)**: every counter starts at 0 and only ever grows, so write one-sided gates (`>= 1`, `>= 2`) or exact ones (`== 0` for "has not happened yet") — a counter is never "unknown", it is "0 so far" (that is the whole point: `opp.cardPlayedThisGame.<defId> == 0` is a legitimate read of "they have not revealed it yet"). Counters are read at the decision point, so an action you are choosing right now never counts towards its own `when`.

### Tuning reachability (counterfactual segment gates)

The two fields below answer "if I spend up to `<K>` elemental tunings now, can I actually pay the action this segment exists for?" — the failure mode they remove is *"I tuned, and the dice are still the wrong colours"*. They are **not** history readouts: they are recomputed from the current state (your dice faces, your hand size, the active character's element, and the card-data skill costs), which is why they are also evaluated, at full precision, in static replay.

- `self.canAfford.<skill defId>.withinTunings.<K>` (boolean): the skill's dice cost can be **paid exactly** — the judgement is `chooseDice`, the engine's own auto-selection, so a same-colour cost is a real same-colour payment rather than a count comparison — after at most `<K>` tunings, **and** the skill's energy cost is covered by the current energy of the character that owns the skill (for a card skill: your active character's energy). Details:
  - `<skill defId>` is a **skill** id — the `#<id>` printed on the deck-detail skill lines, the same namespace as `then.skill_def_id` / `then.skill_type` matching. It is **not** a card defId; and it must be one of *your* cards/characters' skills (validation checks this).
  - `<K>` is an integer `0`–`16`. **`0` is legal and useful**: it means "no tuning, judge the dice I hold right now", i.e. the exact-payment form of `dice.<element>+omni >= n`.
  - Each tuning burns one hand card, so the real budget is `min(K, hand size)` — a plan with 2 cards in hand cannot reach a state that needs 3 tunings, and the field says `false` rather than pretending.
  - **Energy does not count as dice weight**: a `3 dice + 3 energy` burst needs `3` payable dice *and* `3` energy on its owner. `self.canAfford.<burst>.withinTunings.0` is exactly the "energy full and dice ready" gate.
  - **It prices the skill only** — it does not include the cost of getting there (a switch costs 1 die) and it does not know whether the owner is still alive or already the active character. When the payoff is on a benched character, pair the reachability gate with the switch step and an `alive` guard (`self.characters.<defId>.alive == true`), exactly as you would without this field.
  - **Unknown vs false**: an unaffordable *known* skill is `false`, so `== false` legitimately means "not reachable yet". A skill id that is not a playable skill of your side is **unknown** — and an unknown value makes the whole `when` **false no matter which side you write it on** (`== true` and `== false` both fail). Such a rule is dead; validation reports it as a hard issue whenever the plan declares a game version.
- `dice.canReach.<element>Omni.withinTunings.<K>` (number): the largest `<element>`-plus-omni count reachable within at most `<K>` tunings. Because it is a number you write the predicate as a comparison: `{"field": "dice.canReach.pyroOmni.withinTunings.2", "op": ">=", "value": 4}` = "within two tunings I can muster 4 pyro+omni". Boundaries: tuning converts the last die that is neither omni nor already the active element **into the active character's element**, so the count only rises for your active element — for any other element the reading is honestly just the current count (not an error); `<K>` is the same `0`–`16` integer domain and `min(K, hand size)` applies; with no active character (or an unreadable element id) it reports the `k = 0` count only, a lower bound and never an optimistic guess.
- **Gate, not quota** (same discipline as `self.tuningsThisGame`): these fields say "the payoff is reachable" — they never cap how often you may tune. The standard use is a *segment* gate: write the payoff rule so it only fires when its own cost is reachable (`self.canAfford.<skill>.withinTunings.<K> == true`), instead of a setup rule that tunes and a payoff that then discovers the dice are still short.

### Board entity fields (both sides visible)

- `self.active.hasStatus.<status defId>` / `self.characters.<defId>.hasStatus.<status defId>` (boolean) and the `opponent.` variants: the character carries an attached entity with that definition id (e.g. a stance/keyword status).
- `self.summons.has.<defId>` / `self.supports.has.<defId>` (boolean) and the `opponent.` variants: that summon / support is on the board. `.count` gives the number, `.has.<defId>` gives the identity — use the identity when the setup matters.
- `self.combatStatus.has.<defId>` (boolean) and the `opponent.` variant: that combat status is on that side's board (the `combatStatus` area of the state — team-wide effects such as the elemental resonances and combat-wide stances). Same shape as `summons.has` / `supports.has`; use it to gate a payoff on "our resonance is up" or "their combat status is gone".
- `self.summons.<defId>.var.<name>` / `self.supports.<defId>.var.<name>` (number) and the `opponent.` variants: the entity's **exposed variable** — e.g. `self.supports.322003.var.material >= 2` (蒂玛乌斯/Timaeus still holds ≥2 forging materials, so an artifact card can still be equipped for free) or `self.summons.114081.var.usage >= 4` (杀生樱/Sesshou Sakura can still trigger its declare-end hit). `<name>` is the engine's variable name (a lowercase identifier such as `material`, `usage`, `progress`), not a display label. **Engine limitation (not a bug): the RPC view exposes exactly one variable per entity — the last visible variable declared in its definition.** When `<name>` is not that one — or the entity is not on the board at all — the field is "unknown" and the condition is **false**; never read a mismatch as `0`. Worked examples: Timaeus exposes `material`; Sesshou Sakura exposes `usage` (its `atk` is a real variable but is not the exposed one, so `var.atk` can never be true).
- `self.active.status.<defId>.var.<name>` / `self.characters.<charId>.status.<defId>.var.<name>` / `self.combatStatus.<defId>.var.<name>` (number) and the `opponent.` variants: the exposed numeric variable of a character-attached status or team combat status (for example remaining `usage` or `duration`). The same visibility rule as summons/supports applies: a missing entity or an unexposed `<name>` is unknown ⇒ the whole condition is false, never numeric 0. When several entities share the definition id, the read uses the first matching entity. Use `.status` for the numeric read; `hasStatus` / `combatStatus.has` remain presence-only checks.
- `self.active.nightsoul` / `self.characters.<defId>.nightsoul` (number) and the `opponent.` variants: that character's Nightsoul points (夜魂值), read from the Nightsoul's Blessing status attached to it (the blessing's cap comes from its own definition — 2 in the current card data — and it is consumed as the points are spent). **0 means the blessing is not on the character** (it leaves the board together with its points), so 0 is a true reading and not "unknown": thresholds such as `self.active.nightsoul >= 2` are safe. This is the only way to see the *value*; `self.active.hasStatus.<blessing defId>` only tells you the status is present.
- `self.active.equipped.<tag>` / `self.characters.<defId>.equipped.<tag>` (boolean) and the `opponent.` variants: some attached entity of that character carries the card tag (`weapon` / `artifact` / `talent` / …; the tag vocabulary is the same as `hand.countWithTag`).
- `self.active.shield` (number): your active character's **effective** shield — shields on its own attached entities plus your combat-status shields (the same reading the engine uses for the lethal check). `self.characters.<defId>.shield` (number) is the **benched** reading: only that character's own attached-entity shields (it deliberately excludes combat-status shields).

### Hand-card attachment fields (self only)

A card in hand can carry an attachment that changes its cost or its playability. These fields read **your own hand only**: the opponent's hand attachments are physically invisible (hidden information, exactly like the opponent's hand contents), so there is no `opponent.` variant. They are part of the same sequence-fields group as the board-entity fields above (`--sequence-fields off` rejects the whole family at once).

- `hand.attached.<attDefId>` (boolean): **some** card in your hand carries that attachment (e.g. `hand.attached.208 == true` = a card has been rendered effectless).
- `hand.<cardDefId>.attached.<attDefId>` (boolean): **that card's** copies in your hand carry the attachment. This is the cost-reduction-aware gate — a 3-same-color card whose copy may have been reduced by one layer is `hand.312010.attached.202 == true` together with a lower gate such as `dice.geo+omni >= 2`; write it as a **separate rule** alongside the full-cost rule (see common dead-rule source ③).
- `hand.countAttached.<attDefId>` (number): how many hand cards carry it, counted **by card, not by layer** (attachment layers are not exposed to the plan).

Attachment defId vocabulary — the shared attachments defined in `@gi-tcg/data` `src/commons.ts` (single source of truth; an unknown defId is rendered by id):

| defId | English name | effect on cost / playability |
|---|---|---|
| 201 | CostIncrease | elemental dice cost +1 per layer (stackable) |
| 202 | CostReduction | elemental dice cost −1 per layer (stackable) |
| 204 | Conductive | no cost change; while in hand, end-phase piercing damage equal to its layers |
| 206 | Empowerment | cost re-typed to uncolored (any dice); tuning this card yields an omni die instead |
| 207 | NoTuningAllowed | this card cannot be tuned away |
| 208 | IneffectiveWhenPlayed | playing this card has no effect — but it remains a legal, payable VALID candidate (flagged `will_be_effectless`), so the engine will not stop the wasted play |

### anyOf (disjunction)

- A `when` array entry may be `{ "anyOf": [ <condition>, <condition>, ... ] }`: the group is true when **any** member is true. The surrounding `when` array is still a conjunction — `[A, anyOf(B, C)]` means `A ∧ (B ∨ C)`.
- Members are ordinary conditions (same closed field set, same `$` references) and **must not** be nested `anyOf` groups. An `anyOf` object must not also carry `field`/`op`/`value`.
- One rule with `anyOf` replaces a per-element clone family: for a 3-same-color cost write **one** rule with `{ "anyOf": [ {"field":"dice.geo+omni","op":">=","value":3}, {"field":"dice.pyro+omni","op":">=","value":3} ] }` instead of N rules with the same `then` (the clones burn priorities and crowd out later rules in the first-match chain).
- If `when` is a disjunction, every member must be a real, checkable precondition: an `anyOf` whose members are all unobservable is still a dead rule.

### Two complete example rules

```json
{ "priority": 20,
  "when": [
    { "field": "self.active.satied", "op": "==", "value": false },
    { "field": "self.active.hp", "op": "<=", "value": 6 },
    { "field": "hand.hasCard.332001", "op": "==", "value": true }
  ],
  "then": { "action_case": "playCard", "card_def_id": 332001, "target": 1605 },
  "sets": ["buff_fed"],
  "reason": "buff-food setup: feed the active character now (food is a fast action, so the turn does not pass here — but the buff must still be readable when the payoff comes up, which can be in a later turn, and a `setsTurn` flag is cleared the moment the turn passes, see Common mistakes; the match-scope `sets` flag records that the buff window is open)" }
```

```json
{ "priority": 18,
  "when": [
    { "field": "plan.flag.buff_fed", "op": "==", "value": true },
    { "field": "self.active.energy", "op": ">=", "value": 2 },
    { "anyOf": [
        { "field": "self.active.defId", "op": "==", "value": 1605 },
        { "field": "self.active.defId", "op": "==", "value": 1602 }
    ] },
    { "field": "self.active.equipped.weapon", "op": "==", "value": true }
  ],
  "then": { "action_case": "useSkill", "skill_type": "burst" },
  "reason": "burst payoff: only after the food buff flag was set (match-scope `sets` — it survives the turn changes between the setup and this payoff) and with the weapon equipped" }
```

### Common mistakes with the sequence fields

- **Illegal flag name**: `"sets": ["buff-fed"]` or `"sets": ["2nd_setup"]` fails validation (`-` and a leading digit are not allowed). Use `buff_fed` / `setup_2`.
- **`sets` on an opening entry**: opening rules (`chooseActive` / `mulligan` / `reroll`) cannot write flags — only `rules` (global or phase) can.
- **Using a turn-scoped field as a cross-turn/cross-round counter**: `plan.turnFlag.*` (and `actionsTakenThisTurn`, `self.lastActionCase`, `self.skillUsedThisTurn.*`, `self.cardPlayedThisTurn.*`, `self.diceSpentThisTurn`) are cleared as soon as the turn passes to the opponent and at every round change — not merely "at the round change". So `plan.turnFlag.fed_last_round == true` is always false in a later round, and `self.cardPlayedThisTurn.X == true` is false again after the opponent acts. If the fact must survive, use the match-scoped counters (`self.cardPlayedThisGame.<defId>`, `self.tuningsThisGame`, `opp.cardPlayedThisGame.<defId>` — they are numbers that only grow), `sets` + `plan.flag.*`, or an observable board fact. Do **not** try to emulate a whole-game counter with `plan.flag.*` + one flag per copy: flags are booleans, so they cannot express "twice".
- **Mistaking `budget` for a tuning quota (or for an action count)**: `budget.perTurn[].diceMax` caps the **dice you spend**, not the number of actions and not the number of tunings — a tuning has a net cost of 0, so it never hits the quota and is never filtered by it. If you want to bound something other than dice spending, write that condition yourself (`actionsTakenThisTurn <= 2`, `self.tuningsThisGame <= 1`, a `plan.flag.*`/`sets` chain).
- **Reading a match-scoped counter as a quota**: `self.tuningsThisGame` / `self.cardPlayedThisGame.*` report what already happened; a rule gated on `self.tuningsThisGame == 0` is not "tune once per game" — it is a rule that retires itself the moment you tune, which is fine for a one-shot *setup* but wrong for a *repeatable* action (the tuning notes above apply in game scope too).
- **`setsTurn` written after a slow action is dead on arrival**: a slow (combat) action — a card marked `slow · combat action` on its deck-detail line, switching, using a skill — hands the turn over immediately, so the turn flag is cleared before your next decision ever evaluates the payoff. `setsTurn` can therefore only sequence a **fast-action chain inside one window** (e.g. `elementalTuning` → skill, a card marked `fast action` → skill: the setup sets the flag, the very next decision in the same window reads it). For a setup whose payoff lands on a later decision window or a later round, use `"sets"` + `plan.flag.*` instead (match-scope: it stays true for the rest of the game — there is no per-round reset).
- **Praying the setup rule runs first**: the engine scans by priority and picks the first rule whose `when` is fully true; the payoff rule with a better action but no flag condition will fire before the setup. Guard the payoff with the flag and guard the setup with an observable precondition (`satied == false`, a dice/HP gate, `self.active.hasStatus.<defId> == false`, a board-state check) — **not** with `actionsTakenThisTurn == 1`, which is true again after every opponent action and therefore does not identify a once-per-round moment. Only fast-action chains can rely on the turn-scoped setup carrying over to the payoff.

## Role declarations (`roles`, optional top-level segment)

The optional `roles` segment turns role responsibilities into **checkable declarations**; it is not a second policy. Every declared role must be realised by a rule, and the P1-4 lint class (`kind="roles"`, advisory) reports the three consistency checks listed below. A plan **without** the key is untouched (no new checks, no `planId` change); a plan **with** the key is content-addressed normally, so the segment enters `computePlanId`.

```json
"roles": {
  "opening": 1104,
  "carry": [1507, 1104],
  "equipment": [{ "cardDefId": 311303, "target": 1507 }],
  "switchTriggers": [{ "to": 1507, "when": [{ "field": "self.active.hp", "op": "<=", "value": 5 }], "reason": "save the low-HP slot" }],
  "skillChain": [
    { "round": 1, "characterDefId": 1104, "skillDefId": 11042, "reason": "charge" },
    { "round": 2, "characterDefId": 1104, "skillDefId": 11043, "reason": "burst" }
  ]
}
```

- Every key is optional, but the segment must declare at least one; unknown keys are rejected. `carry` is a non-empty de-duplicated array of character defIds, and every declared character / equipment card must be in your deck.
- `opening` (one character defId): the declared opening slot. **Every** `opening.chooseActive` entry must point to it — the lint cannot evaluate `when`, so any entry can be the first match and a later conditional entry must not silently change the starter.
- `carry` and `equipment` (`{cardDefId, target}` entries): an equipment target must belong to a declared carry. The lint also scans all equipment `playCard` rules and reports any numeric `target` outside `roles.carry`; each `roles.equipment` declaration must have a matching `playCard` rule (same `card_def_id` + same `target`), so the segment cannot remain a side description.
- `switchTriggers` (`{to, when?, reason}`): each trigger must be realised by a `then.action_case: "switchActive"` rule whose `target` is `to`; otherwise the lint reports an unbacked declaration.
- `skillChain` (`{round, characterDefId, skillDefId? | skillType?, reason}`): each step must be realised by a `useSkill` rule **whose skill owner resolves to `characterDefId`** (a rule whose owner cannot be resolved counts as not matching; B's burst never realises A's burst), **and** it must pass the same P0-3 resource/timing arithmetic as the energy lint: for `round >= 2` the skill-only energy ceiling for that character by that round must cover the skill's energy cost, and a burst step needs an earlier round-bounded **charging** action (an earlier chain step or a `useSkill` rule that is neither a burst nor an energy-costing skill; a burst — including the same burst — never counts as charging). The lint message prints the formula and says explicitly that this is static arithmetic, not a feasibility proof.
- Reflecting on this segment: the `revise_roles` patch op replaces the **whole** `roles` segment (`roles: null` removes it); there is no per-entry splice. Unknown op names and unknown keys are rejected, so `revise_roles` (or a full draft, or `atomicSet` containing `revise_roles` + rule ops) is the only patch path. The merged tree is re-validated and its planId is recomputed, so an `atomicSet` commit that declares a different planId is rejected as a whole.
