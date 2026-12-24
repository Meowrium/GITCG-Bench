# Sequence facilities (plan flags, within-turn action history, whole-game counters, board entity fields, anyOf)

These are the *sequencing* fields: they let one rule set up a later rule instead of repeating whole rules per element/card. They are only usable together with the flag keys below.

- **Plan flags** (set by the rule that is actually chosen, read as a boolean condition):
  - `plan.flag.<name>` (boolean): a **match-scope** flag — once set it stays set until the game ends. `<name>` must match `^[A-Za-z][A-Za-z0-9_]{0,31}$`.
  - `plan.turnFlag.<name>` (boolean): a **turn-scope** flag — it is cleared whenever the turn key changes: as soon as the turn passes to the opponent, and at every round change (same reset point as `actionsTakenThisTurn`).
  - Writing them: a rule may carry `"sets": ["<name>", ...]` (match scope) and/or `"setsTurn": ["<name>", ...]` (turn scope). A rule's `sets` fire only when the rule is actually chosen; turn-flags reset as soon as the turn passes to the opponent and at each round change; game-flags persist. Rules that only thenMiss, and every fallback decision, set nothing. An unset flag reads as `false`. `sets`/`setsTurn` are only allowed on `rules` entries (not on `opening` entries).
- **Within-turn action history** (your own actions in the current turn; all reset as soon as the turn passes to the opponent, and at every round change):
  - `self.lastActionCase` (string): the action case you took most recently in the current turn — one of `useSkill` / `playCard` / `switchActive` / `declareEnd` / `elementalTuning`, or `"none"` on your first action of the turn.
  - `self.skillUsedThisTurn.<type>` (boolean, `type` ∈ `normal_attack` / `elemental_skill` / `burst`): whether you already used a skill of that type in the current turn.
  - `self.cardPlayedThisTurn.<card defId>` (boolean): whether you already played that card in the current turn.
  - `self.diceSpentThisTurn` (number): how many dice you have **already spent** in the current turn. The reading is the **net pool cost** of the actions actually executed — for every action the engine really took that many dice out of your pool (so a cost reduction counts at its real, reduced price, and a `switchActive` that the engine treats as free counts 0). **`elementalTuning` counts 0**: the engine takes one die and gives back one die of the active element, so your dice **count** is unchanged — tuning is a conversion, not a spend (its hand-card cost is what `hand.count` / `self.tuningsThisGame` measure). The value is read at the decision point, so the action you are choosing right now never counts towards its own condition. It is the same counter the top-level `budget` segment enforces: a `budget.perTurn[].diceMax` hit turns it into a hard gate that filters out every candidate with a net cost above 0. Writing the condition yourself (`self.diceSpentThisTurn >= 3`) is the manual form — useful when you want a *rule* to stand down after a spend without changing when **everything** stands down; use `budget` when the cap should hold no matter which rule would have fired.
- **Whole-game counters** (match-scoped: counted from the first action of the game and **never cleared** — not when the turn passes, at no round change; the opposite scope from the within-turn history just above, and the only fields that can express "how many times so far"):
  - `self.cardPlayedThisGame.<card defId>` (number): how many times you have played that card in this whole match (per-card defId).
  - `self.tuningsThisGame` (number): how many `elementalTuning` actions you have executed in this whole match. A **readout, never a quota** — tuning has no per-turn limit, so gate tuning on the need (`dice.<element>+omni <= N`, `hand.count >= M`) and not on this counter.
  - `opp.cardPlayedThisGame.<card defId>` (number): how many times the opponent has **publicly** played or discarded that card in this whole match (visible information only, hence a lower bound: an event card played from hand and a publicly visible discard count; the opponent's tunings / hand-overflow discards are invisible to you and are not counted, and neither are cards they merely drew). It is the field for history-dependent defence — "they have already revealed 2 copies of their key card, so cover it" — and such a rule is **not** a dead rule.
  - All three read `0` until the event happens, so `== 0` means "not yet" and one-sided gates (`>= 1`, `>= 2`) are the normal shape; they are read at the decision point, so the action you are choosing right now never counts towards its own `when`.
<!-- v3-telemetry:start -->
  - Counter update (2B): opponent equipment/support cards (including talents attached through the equipment path) also increment `opp.cardPlayedThisGame.<card defId>` when they move from the hand to the board via `moveEntity` (`equip` / `createSupport`). Count once per card entity; later removal or replacement of that same entity does not count again. Cards drawn or moved from the deck or another non-hand area do not count.
- **Current-hand exact count**: `hand.countCard.<defId>` (number) is the exact number of copies of that card in your current hand. It is not a history counter: use it for duplicate-safe tuning / discard protection, with the same closed field semantics as `hand.hasCard.<defId>`.
<!-- v3-telemetry:end -->
- **Tuning reachability — "can this segment even be walked?"** (computed from the **current** state, not from history: dice + hand size + active element + the card-data skill costs; therefore also evaluated in static replay, unlike the history fields above):
  - `self.canAfford.<skill defId>.withinTunings.<K>` (boolean): true when that skill's dice cost can be **paid exactly** (`chooseDice`: same-colour, uncoloured and omni all handled — this is stricter and more honest than `dice.<element>+omni >= n`, which cannot express a same-colour cost) after at most `<K>` elemental tunings, **and** the skill's energy cost is satisfied by its owning character's current energy (your active character's energy for a card skill). `<skill defId>` is a **skill** id (the `#<id>` on the deck-detail skill lines; the same namespace as `then.skill_def_id`), not a card id. `<K>` is an integer `0`–`16`; **`0` is legal and means "no tuning — judge the current dice only"**. Every tuning burns one hand card, so the real budget is `min(K, hand size)`. **Energy is never folded into the dice weight**: a `3 dice + 3 energy` burst needs both legs.
  - `dice.canReach.<element>Omni.withinTunings.<K>` (number): the largest `<element>`-plus-omni count reachable within at most `<K>` tunings. Use a comparison: `{"field": "dice.canReach.pyroOmni.withinTunings.2", "op": ">=", "value": 4}` = "within two tunings I can muster 4 pyro+omni". Tuning turns the last non-target / non-omni die into the **active character's** element, so the count only rises for your active element; for any other element the reading is honestly just the current count. With no active character it reports the `k = 0` count only — a lower bound, never an optimistic guess.
  - **Use them as the hard gate of a segment** ("commit the burst segment only when the burst is actually reachable"), not as a quota: like `self.tuningsThisGame`, this is ordering/gating and it never caps how often you may tune. An unaffordable but known skill is `false` (so `== false` legitimately means "not reachable yet"); a skill id that is not a playable skill of your side is **unknown**, and an unknown value makes the whole `when` false — that rule is dead and validation rejects it as a hard issue whenever the plan declares a game version.
- **Board entity fields** (visible for both sides; read straight from the state):
  - `self.active.hasStatus.<status defId>` / `self.characters.<defId>.hasStatus.<status defId>` (boolean) and the `opponent.` variants: the character carries an attached entity with that definition id (e.g. a food/stance status). `self.summons.count` tells you *how many* summons you have; `self.summons.has.<defId>` tells you *which*.
  - `self.summons.has.<defId>` / `self.supports.has.<defId>` (boolean) and the `opponent.` variants: that summon / support is on the board.
  - `self.combatStatus.has.<defId>` / `opponent.combatStatus.has.<defId>` (boolean): that combat status is on that side's board (the team-wide `combatStatus` area — resonances, combat-wide stances). Same shape as `summons.has` / `supports.has`.
  - `self.summons.<defId>.var.<name>` / `self.supports.<defId>.var.<name>` (number) and the `opponent.` variants: the entity's **exposed variable** (e.g. `self.supports.322003.var.material >= 2` = Timaeus still holds ≥2 forging materials). **Engine exposes only the entity's last-declared visible variable** (Timaeus exposes `material`, Sesshou Sakura exposes `usage` — its `atk` is a real variable but not the exposed one), so any other `<name>`, or an entity that is not on the board at all, reads as unknown ⇒ the condition is false — never read a mismatch as `0`.
<!-- v3-telemetry:start -->
  - `self.active.status.<defId>.var.<name>` / `self.characters.<charId>.status.<defId>.var.<name>` / `self.combatStatus.<defId>.var.<name>` (number) and the `opponent.` variants: the exposed variable of a character-attached status or team combat status, such as remaining `usage` or `duration`. Missing entities and unexposed variable names are unknown ⇒ false, not 0; multiple same-defId attachments read the first matching entity. These are numeric `.status` reads, distinct from the presence-only `hasStatus` / `combatStatus.has` checks.
<!-- v3-telemetry:end -->
  - `self.active.nightsoul` / `self.characters.<defId>.nightsoul` (number) and the `opponent.` variants: that character's Nightsoul points (read from the Nightsoul's Blessing status attached to it). **Absent = 0** — the blessing leaves the board together with its points, so `self.active.nightsoul >= 2` is a safe threshold rather than an unknown.
  - `self.active.equipped.<tag>` / `self.characters.<defId>.equipped.<tag>` (boolean) and the `opponent.` variants: the character has an attached entity carrying that card tag (`weapon` / `artifact` / `talent` / …; same tag vocabulary as `hand.countWithTag`).
  - `self.active.shield` (number): the active character's effective shield = shields on its own attached entities **plus** your combat-status shields (same reading the engine uses for the opponent's lethal check). `self.characters.<defId>.shield` (number) is the **benched** reading: only that character's own attached-entity shields.
- **Hand-card attachment fields** (**self only** — these read *your own* hand):
  - `hand.attached.<attDefId>` (boolean): **some** card in your hand carries that attachment (`hand.attached.208 == true` = a card has been rendered effectless).
  - `hand.<cardDefId>.attached.<attDefId>` (boolean): **that card's** copies in your hand carry the attachment. This is the cost-reduction-aware gate: a card whose copy may carry one layer of 202 is written as `hand.312010.attached.202 == true` **together with** a lower dice gate (e.g. `dice.geo+omni >= 2`) in a separate rule — never write the lower gate unconditionally.
  - `hand.countAttached.<attDefId>` (number): how many hand cards carry it, counted **by card, not by layer** (attachment layers are not exposed).
  - No `opponent.` variant exists: the opponent's hand attachments are physically invisible (hidden information, exactly like the opponent's hand contents), so a rule can never be gated on them.
  - Attachment defId vocabulary (the shared attachments in `@gi-tcg/data` `src/commons.ts`): **201** CostIncrease (elemental dice cost +1 per layer) · **202** CostReduction (−1 per layer) · **204** Conductive (no cost change) · **206** Empowerment (cost re-typed to uncolored/any dice) · **207** NoTuningAllowed (cannot be tuned away) · **208** IneffectiveWhenPlayed (playing it does nothing, but it stays a legal VALID candidate). An unknown defId is written by id; the value of these fields is `false` / `0` when nothing carries the attachment.
- **`anyOf` (disjunction)**: a `when` array entry may be `{ "anyOf": [ <condition>, <condition>, ... ] }` — the group is true when **any** member is true; the surrounding `when` array is still a conjunction, so `[A, anyOf(B, C)]` means `A ∧ (B ∨ C)`. Members are ordinary conditions and **must not** contain another `anyOf`. **One rule with `anyOf` replaces a per-element clone family** — the classic case is a same-color cost: instead of writing the same `then` once per die color (`dice.geo+omni >= 3`, then `dice.pyro+omni >= 3`, …), write ONE rule whose `when` is `[anyOf(dice.geo+omni >= 3, dice.pyro+omni >= 3, ...)]`. Cloning the rule per color burns priorities and crowds out later rules in the first-match chain.

**Writing discipline (sequences).** To express a combo/sequence, set a flag in the setup rule and require it in the payoff rule (e.g. an `elementalTuning` setup rule `setsTurn: ["tuned"]` with the skill rule requiring `plan.turnFlag.tuned == true` — `setsTurn` only sequences a fast-action chain inside one window; for a setup whose payoff lands in a later window use `sets` + `plan.flag.*`); do NOT rely on round numbers alone for sequencing. Use `self.cardPlayedThisTurn.<id>` / `self.lastActionCase` for within-turn ordering, and the whole-game counters (`self.cardPlayedThisGame.<id>` / `self.tuningsThisGame` / `opp.cardPlayedThisGame.<id>`) when the fact must survive the turn change — a flag is a boolean and cannot say "twice", a counter can. **When the payoff needs dice you do not hold yet, gate the payoff on reachability rather than hoping the tuning works out**: `self.canAfford.<skill defId>.withinTunings.<K> == true` (or `dice.canReach.<element>Omni.withinTunings.<K> >= n`) is checked against the current dice, so the segment is only committed when it can actually be walked — a segment that would fail *after* tuning never starts. **This is ordering, never a quota**: if the setup is an `elementalTuning`, the payoff rule reads `plan.turnFlag.tuned == true`; the tuning rule itself must **not** read `plan.turnFlag.tuned == false` to "tune at most once" — elemental tuning has no per-turn limit (each use burns 1 card for 1 die of the active element and the dice count is unchanged), and such a self-latch only stops the plan from fixing its dice a second time. Gate tuning on the need instead (`dice.<active element>+omni <= N`, `hand.count >= M`); repeated tuning is safe through `then.discard`, not through a counter.


- **Turn flags work within the same action window**: a fast action (an `elementalTuning`, a card marked `fast action` on its deck-detail line — food / equipment / support cards and most event cards all qualify, as does a quick-switch card) that sets a turn flag can gate your very next action in that same action window — this is the standard way to write "first A, then B in one action window" (`elementalTuning` → the skill it paid for, a fast card → skill, a quick-switch card → switch in). **A slow action (a card marked `slow · combat action`, switching, using a skill) hands the turn over immediately, so a turn flag set by it is already cleared at the payoff — sequence those with `sets` instead.**
- **Every flag you set must have at least one downstream rule that reads it.** A flag nobody reads is dead weight: it fires, enters the trace, and never changes a decision. Before writing `sets`/`setsTurn`, name the payoff rule that requires the flag. If a middle rule both reads a flag and sets the next one, close the chain — the last flag must also have a reader, otherwise drop that `setsTurn`.
- `self.skillUsedThisTurn.<type>` records that you already used a skill of that **type** in the current turn (the set is keyed by skill type, not by skill definition id — two different normal attacks collapse into one flag, and a skill whose type cannot be resolved sets nothing). It is **not** a "once per round" gate: using a skill is a slow action that hands the turn over, so the flag is cleared before your next decision; use an observable status or `skill_def_id` when you need per-skill identity. `self.lastActionCase == "none"` marks your first action of the turn.
- **The payoff rule's flag condition must be a conjunction — never merely one member of an `anyOf` group.** A read like `anyOf(plan.turnFlag.X == true, opp.threat.lethalP <= 0.4)` means the chain fires (or doesn't) for reasons unrelated to the setup: the setup's work is neither required nor credited, and such payoff rules are typically never even evaluated. Wrong: `{ "anyOf": [ { "field": "plan.turnFlag.fast_switch", "op": "==", "value": true }, { "field": "opp.threat.lethalP", "op": "<=", "value": 0.4 } ] }`. Right: `{ "field": "plan.turnFlag.fast_switch", "op": "==", "value": true }` as one conjunct of the payoff rule's `when`.
- **The payoff rule must outrank the generic rules of its action class.** If a general attack / rotation / burst rule sits at a smaller priority number than the payoff, the generic rule fires first at every decision point and the chain is never even evaluated (`hits + thenMiss == 0` — a chain that exists on paper but never acts). Put the payoff immediately after its setup rule.
- **Prefer payoffs that are almost always available** (switching to a character, playing a named card): their conversion rate approaches 100%. A skill payoff converts only when the dice cooperate (empirically ~1/3); if a chain must cash out through a skill, gate the setup so the dice are held ready.

Short examples (buff food → burst with a match flag; weapon → normal attack with a match flag; a fast-action chain with a turn flag):

```json
{ "priority": 20, "when": [{ "field": "self.active.satied", "op": "==", "value": false }],
  "then": { "action_case": "playCard", "card_tag": "food" },
  "sets": ["buff_fed"], "reason": "buff-food setup: play the food first (food is a fast action, so the turn does not pass here) — but the buff must still be readable when the payoff action comes up, which can be in a later turn, and a `setsTurn` flag is cleared the moment the turn passes; the match-scope `sets` flag records that the buff window is open" }
```

```json
{ "priority": 21, "when": [
    { "field": "self.active.energy", "op": ">=", "value": 2 },
    { "field": "plan.flag.buff_fed", "op": "==", "value": true }],
  "then": { "action_case": "useSkill", "skill_type": "burst" },
  "reason": "burst payoff: only after the food buff flag was set (match-scope `sets` — it survives the turn the setup action handed over)" }
```

```json
{ "priority": 30, "when": [{ "field": "self.active.equipped.weapon", "op": "==", "value": false }],
  "then": { "action_case": "playCard", "card_tag": "weapon", "target": 1602 },
  "sets": ["weapon_up"], "reason": "equip the weapon once (match-scope `sets`: it stays true for the rest of the game — there is no per-round reset, unlike `setsTurn`)" }
```

```json
{ "priority": 31, "when": [{ "field": "plan.flag.weapon_up", "op": "==", "value": true }],
  "then": { "action_case": "useSkill", "skill_type": "normal_attack" },
  "reason": "normal attack payoff: the match-scope `plan.flag.weapon_up` set by the weapon rule is the whole gate (guards on `self.cardPlayedThisTurn.*` only see the current action window)" }
```

```json
{ "priority": 40, "when": [{ "field": "hand.count", "op": ">=", "value": 2 }],
  "then": { "action_case": "elementalTuning" },
  "setsTurn": ["tuned"], "reason": "fast-action setup: tuning does not hand the turn over, so the turn flag set here is still readable by the very next decision in this same window" }
```

```json
{ "priority": 41, "when": [
    { "field": "plan.turnFlag.tuned", "op": "==", "value": true },
    { "field": "dice.geo+omni", "op": ">=", "value": 3 }],
  "then": { "action_case": "useSkill", "skill_type": "elemental_skill" },
  "reason": "same-window payoff: the turn flag proves the tuning just happened in this window — `setsTurn` is only usable for a chain that stays inside one window (a later-window setup must use `sets` + `plan.flag.*`)" }
```

```json
{ "priority": 41, "when": [
    { "field": "self.canAfford.17033.withinTunings.2", "op": "==", "value": true },
    { "field": "self.active.defId", "op": "==", "value": 1703 }],
  "then": { "action_case": "useSkill", "skill_type": "elemental_skill", "skill_def_id": 17033 },
  "reason": "segment gate: commit the 5-cost skill only when TWO tunings are enough to pay it exactly (same-colour cost — `dice.dendro+omni >= 5` alone would over-promise). The segment therefore never starts a tuning it cannot finish; `self.canAfford` also covers the energy leg when the skill has one" }
```
