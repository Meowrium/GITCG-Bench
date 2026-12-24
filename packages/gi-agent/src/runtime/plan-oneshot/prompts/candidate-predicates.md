# Read-only public candidate predicates (`cand.exists.*`, opt-in expression surface)

A `when` condition (in `reflexRules`, intent `entry_when`, intent-local `rules`, `phases[].rules`, or global `rules`) may test whether the engine's **current legal action request** contains at least one candidate matching a fixed specification. These predicates are read-only: they never change the candidate set, the chosen action, or any state.

## Scope and evaluation point

- The pool is the **engine's own valid candidates** for the current action request (`validity === VALID`). It is evaluated **before** `handPolicy` and before any budget gate, so an intent's private hand restriction can never turn its own entry condition on or off.
- Each predicate consumes only player-visible RPC fields (`action` payload) and the official single-step `preview` of that same candidate action instance. No hidden hand, no opponent deck, no multi-step search.
- When no candidate pool is available (older logs, static replay, opening hooks), every `cand.exists.*` field evaluates to **unknown/not-evaluable** (the condition never becomes true and is never counted as a negative sample). It does not silently read as `false`.
- The field type is boolean: compare with `==` / `!=` against bare JSON `true` / `false` (never the strings `"true"` / `"false"`).

## The seven closed forms

| Field | True when a valid candidate exists that ... |
|---|---|
| `cand.exists.skill.<skill_def_id>` | uses that skill (`useSkill` with `skillDefinitionId == <skill_def_id>`) |
| `cand.exists.skill.<skill_def_id>.kills` | uses that skill AND its single-step `preview` defeats **any** enemy character (same candidate instance and same damage entry) |
| `cand.exists.skill.<skill_def_id>.killsActive` | uses that skill AND its single-step `preview` defeats the enemy's **current active** character (same candidate instance; a backstage defeat is not attributed to the front) |
| `cand.exists.card.<card_def_id>` | plays that card (`playCard` with `cardDefinitionId == <card_def_id>`) |
| `cand.exists.switch.<char_def_id>` | switches to that character (`switchActive` with `characterDefinitionId == <char_def_id>`) |
| `cand.exists.anyKills` | regardless of action kind, its single-step `preview` defeats any enemy character |
| `cand.exists.anyKillsActive` | regardless of action kind, its single-step `preview` defeats the enemy's current active character |

Notes on boundaries:
- `<skill_def_id>`, `<card_def_id>`, `<char_def_id>` are definition IDs (integers), not entity IDs. The validator checks them against the version data when available.
- `.kills` covers backstage enemies; `.killsActive` is strictly the current active enemy. If the active enemy is already defeated or absent, both are false for that request.
- `cand.exists.*` answers "does a legal candidate exist", **not** "will it be executed", "is it affordable after `handPolicy`", "is it a guaranteed lethal", or "is it a good move". Pair it with ordinary state conditions and with `then` filters when you need the action chosen.

## When to use them

- Use as an entry or reflex gate when the right line depends on whether an action is actually available right now (e.g. a kill is on the table, a skill can be paid, a switch candidate exists), instead of duplicating fragile dice/energy arithmetic.
- Prefer `reflexRules` for urgent preemptions (e.g. an immediately available lethal), intent `entry_when` for routing into an intent whose follow-up assumes that candidate exists, and ordinary `rules` for per-action selection.
- These predicates are optional. Do not add them where an existing state condition already expresses the intent; do not make an entry depend solely on a candidate predicate that is usually false.
