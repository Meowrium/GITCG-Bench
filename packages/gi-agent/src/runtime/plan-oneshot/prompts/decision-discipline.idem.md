## 2. A rule can fire many times in one round — say what the second and third firing does

`actionsTakenThisTurn`, `self.skillUsedThisTurn.<type>`, `self.cardPlayedThisTurn.<defId>`,
`self.lastActionCase` and `plan.turnFlag.<name>` **reset every time the turn comes back to
you** (after each of the opponent's actions). They describe your *current continuous block of
actions*, not the whole round. Never use them as a "once per round" gate.

For idempotence use **observable board state** instead:

| you want | write |
|---|---|
| do not re-attach a character status | `self.active.hasStatus.<statusDefId> == false` (or `self.characters.<defId>.hasStatus.<defId> == false`) |
| do not re-place a summon / support | `self.summons.has.<defId> == false` / `self.supports.has.<defId> == false` |
| do not re-equip | `self.active.equipped.<tag> == false` |
| food once per **target character** per round | `self.characters.<target defId>.satied == false` — the satiated status lands on the character the food is **fed to**, not on the active character, so a bench-feed rule (`playCard` + numeric `target` = that bench defId) must gate on that character's own field. `self.active.satied == false` is only the right gate when the rule really feeds the active character (engine-enforced, correct) |
| one named card per round | prefer `self.cardPlayedThisTurn.<defId> == false` only when you accept block scope |

**Skills that attach a status, deal no damage and give no energy are pure setup.** They exist
to be cast **once**; the deck detail marks them (a `(this skill does not generate energy)`
note or a cost row with no damage), and a skill whose whole effect is "attach status X" must
be gated on `self.active.hasStatus.<X> == false`. Without that gate the rule re-casts it at
every decision point where the 1-die cost is payable — a die and a whole action that change
nothing. The same applies to every support/equipment/food rule you write: if casting it twice
does nothing, the `when` must say so.
