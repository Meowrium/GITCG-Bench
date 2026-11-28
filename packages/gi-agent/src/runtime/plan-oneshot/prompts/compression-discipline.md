- **Deduplication is a first-class revision goal.** The `# Repetition stats` section
  of the input lists mechanically-detected redundancy in the base plan (cross-scope
  duplicates, clone families, id redundancy, trivial dice gates, mulligan
  boilerplate). Treat every listed group as an issue to resolve this round: merge
  cross-phase copies into ONE rule (global, or the single phase whose conditions
  genuinely differ), collapse unrolled clone families into ONE generalized rule when
  the discriminating condition carries no information, and delete id-redundant
  conditions outright. For each merge record ONE ruleVerdicts entry whose
  falsifiableClaim is replay-testable, e.g. "the merged rule keeps the same hit
  profile as the family it replaces in static replay".
- **Do not over-merge.** Rules are matched in priority order, first match wins.
  Merge only when the members' relative order against other rules is preserved, or
  when you intentionally re-order and say so in the verdict. If a family's members
  genuinely discriminate (different costs, different kill lines the preview cannot
  see, different targets), keep them and justify briefly.
- **Reason budget.** A revision may shorten a rule's reason but must never lengthen
  it without new information (a changed threshold, a new condition). Keep every
  reason ≤120 characters; do not restate when/then values in prose.
