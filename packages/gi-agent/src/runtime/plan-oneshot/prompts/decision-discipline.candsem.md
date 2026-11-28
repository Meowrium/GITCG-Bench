## 3. One rule, several candidates: the engine chooses, not you

When one rule matches several legal candidates the engine takes the one with the **largest
total damage preview against the opponent**; `prefer_reaction` only adds a tie-break when the
damage is exactly equal, and every non-damage candidate scores 0 (the winner is then decided
by candidate order). Consequences:

- `prefer_reaction` is **not** a filter. If you want "the cheaper of the two skills", "the one
  that applies the element instead of the one with more raw damage", or "this named card and
  not its sibling", you must either name it (`skill_def_id` / `card_def_id`) or split the rule
  with a discriminating `when` (`dice.<element>+omni`, `self.active.energy`, `self.active.hp`).
- "Cheapest sufficient action" is expressed by ordering rules, not by a preference: put the
  cheap/utility rule at a smaller priority with the exact condition where it is correct, and
  let the expensive one act as the fallback.

## 4. A rule must say which target it binds

`kills: true` and `damage_min` are evaluated against **all** opponent characters (any kill /
the total damage across targets), not against `target`. A rule whose meaning depends on a
specific victim must say so in `when` (`opponent.active.hp <= n`,
`opponent.characters.<defId>.alive == true`, `opponent.active.aura == ...`) or accept that
collateral damage may satisfy it.
