## Deduplication with ops

Merging a duplicate group or clone family = at most ONE `add` (the generalized
rule, or nothing if one member is already the right general form) plus one `remove`
per redundant ruleRef. A family of N copies therefore costs at most N+1 ops, not
N revisions — deduplicate whole families in a single command instead of spending
one command per copy. Removed rules need no verdict beyond the merge verdict's
falsifiableClaim; the static-replay verification after each merge is the check
that matching behavior was preserved.
