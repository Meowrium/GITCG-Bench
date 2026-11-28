## 7. Keep the phase structure — do not delete structure to save rules

Rule economy is about **not duplicating behaviour**, not about deleting structure. `phases`
(e.g. `early_game` / `mid_game` / `late_game`) are a legitimate and recommended way to
describe a staged plan: the engine takes the first phase whose `when` holds and puts that
phase's rules in front of the global chain, so a few phase-scoped rules express "how the plan
changes as the game develops" that a flat global chain cannot.

- Do **not** drop `phases` merely to reduce the rule count. If two phases carry the same
  behaviour, keep one copy and put it in the global `rules` — that is the economy asked for
  above; it is not a reason to delete the stage structure itself.
- If the deck has a distinct opening (setup / ramp / first-formation) and a distinct late plan
  (burst window / rotation / close), express each as a phase with 2–4 rules gated on `round`,
  `self.supports.count`, energy or aura, and keep the common play in the global chain.
- The same applies to the `opening` section (chooseActive / mulligan / reroll): those entries
  are not part of the priority budget — use them.
