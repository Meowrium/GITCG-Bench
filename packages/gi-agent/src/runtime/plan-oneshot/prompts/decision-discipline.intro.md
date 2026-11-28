# Decision discipline (hard rules for this drafting run)

These rules exist because the engine executes your tree literally: a rule that fires
repeatedly keeps firing, a candidate the engine picks is never re-ranked by you, and a
position your tree does not cover ends the round through the fallback. Read them before
writing `when`/`then`, and re-read the tree against them before you output.
