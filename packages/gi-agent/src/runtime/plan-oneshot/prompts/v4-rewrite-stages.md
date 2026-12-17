# V4 stage-mesh contract (this arm only)

The rewritten general layer must stay a full-cycle intent state machine, and the structural gate checks this before anything lands:

1. every general-layer intent declares `phaseClass` ∈ `"opening"` / `"convert"` / `"close"`;
2. all three classes are present — `opening` (opening fork), `convert` (mid-game burst axis switch or defeat pivot), `close` (endgame lethal chain or control lock);
3. at least one `next` out-edge connects intents of **different** classes;
4. `convert` and `close` each have an intent that can become active after round 1 (through `entry_when` or a reachable `next` edge), and every non-`close` intent declares an exit.

When the evidence shows an intent that **was** active and still chose the worse action, repair that intent's own chain in place (`general:intent:<id>:global:<priority>` / `single:<label>:intent:<id>:global:<priority>`, script steps `<...>:script:<k>`) instead of adding another intent or a global duplicate. A coverage hole and a local mis-order are different defects; only the first is answered by adding structure.
