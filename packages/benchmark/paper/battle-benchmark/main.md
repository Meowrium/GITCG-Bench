# GITCG-Bench: Can LLM Agents Master — and Self-Improve in — Genius Invokation TCG?

> **Draft v0.3 (working paper skeleton).** v0.1 described an interactive-LLM agent design
> (a live LLM taking every decision via tool calls at match time, with a free-text
> `LLMDeckKnowledge` memory artifact); v0.2 replaced it with the **decision-tree
> authoring** design (the LLM writes the complete match policy offline as a validated
> decision tree (`GamePlanV1`); a deterministic executor plays the matches;
> self-improvement is decision-tree revision across generations). **v0.3 restricts the
> experimental configuration to the oracle-free (engine-only) harness**: all revision
> evidence and all reported quantities come from engine-side facts — validation,
> execution-trace counts, static replay, and same-seed paired outcome statistics — and no
> score-based oracle (external NN checkpoint or ISMCTS back-computation) participates in
> any experiment described here. Modeled on PTCG-Bench (Hua et al., 2026,
> arXiv:2605.29653).
> Source of truth for the implemented design: `packages/gi-agent/docs/records/archived/testing/2026-08-21-one-shot-gameplan-benchmark.md`
> (component design and pilot log), `packages/gi-agent/docs/records/implemented/process/2026-08-30-oracle-free-selfevolution-arm.md`
> (engine-only evidence arm and its S-series protocol),
> `packages/gi-agent/docs/oracle-free-harness-metrics.md` (artifact schema and counting
> conventions), and the `plan:*` CLI contract in `packages/gi-agent/AGENTS.md`. The v0.1
> online-LLM design docs (`packages/benchmark/battle-benchmark/DESIGN.md` v0.9 and
> `SELF-EVOLUTION-IMPL.md` v0.2) are **superseded** and kept for history. This document is
> a *paper draft*, not a design doc — where the two disagree, the implementation/design
> docs win and this draft must be updated.
>
> **Writing status:**
> - **Essentially complete:** §2.1 + Appendix A (game rules), §2.2 (formalization), §3
>   (benchmark design as implemented in the oracle-free configuration).
> - **Skeleton / TBD:** abstract numbers, Table 1 justification, §4 confirmatory
>   experiments (pilot evidence in §4.6 is internal and unreleased), Appendix B (deck
>   pool), §6 conclusion wording, references formatting.
> - **Figures:** all screenshots are placeholders to be filled manually — see
>   `figures/README.md`.
> - Title is tentative ("GITCG-Bench" is a placeholder name).

---

## Abstract

Given a strategically complex card game, human players can quickly learn to devise strategies
after playing a few rounds. Autonomous LLM agents require similar capabilities in realistic
interactive environments, yet existing agent benchmarks rarely measure *attributable*
improvement: a rising win rate is easily confounded by luck, drift in the agent's own
configuration, or leakage from training data. We present GITCG-Bench, a benchmark built on
Genius Invokation TCG (GITCG) — the two-player, dice-driven trading card game of *Genshin
Impact* — in which the LLM acts as an **offline strategy author** rather than a live player.
Before a match, the model compiles its knowledge of a deck and matchup into a single,
machine-validated **decision tree** (`GamePlanV1`): a priority-ordered rule list over the
observable, player-view state, covering opening choices (initial active character, mulligan,
dice reroll), conditional phases, a global rule chain, a mandatory pre-game prediction block,
and a fixed fallback policy. A deterministic engine-side executor then plays the match — and
every match in the benchmark — without further LLM interaction. GITCG-Bench measures two
complementary capabilities: (1) **decision-making as authored**, audited per decision point
from the execution trace — rule coverage versus fallback, per-rule hit and dead-rule probes
(`thenMiss`, zero-hit rules), validation-time violations, and counterfactual single-rule
ablations judged on engine-side criteria; and (2) **attributable self-improvement**, in
which successive generations of the decision tree are revised from match evidence under a
strict control-arm protocol (no-reflection, shuffled-history, evidence-source, and resting
controls) with same-seed paired ladders, fresh-seed re-tests, and pinned game-data
versions. All experiments run in the **oracle-free configuration**: revision evidence and
every reported quantity come from engine-side facts — the rule engine (rules-as-code), a
static plan validator, execution-trace counts, and paired outcome statistics — with no
human annotation, no LLM-as-judge, and no score-based oracle (external neural-network or
search-based attribution) in the loop or in the reported numbers. Because deck matchups
are non-transitive, GITCG-Bench reports no single scalar score; all win-rate claims are
made within (deck × opponent × turn-order) cells with confidence intervals, and are
presented as matchup matrices and learning-curve families.
**[TBD: 2–3 sentences of headline results once Stage 1–2 experiments are run; pilot
evidence in §4.6.]**
Code and data will be available at **[TBD]**. [TBD: public repo URL + citation format.]

---

## 1 Introduction

Games have long served as important testbeds for autonomous agents, driving progress from
Atari (Mnih et al., 2015), Go (Silver et al., 2017), and StarCraft II (Vinyals et al., 2019)
to recent LLM agents in Minecraft (Wang et al., 2023) and Diplomacy (Team et al., 2022).
Trading card games (TCGs) are a particularly informative frontier: they combine hidden
information, stochastic resources, free-text card effects, and long-horizon planning in a
single competitive loop, and have recently attracted dedicated LLM-agent benchmarks such as
TCG-Bench (Alrashed et al., 2026) and PTCG-Bench (Hua et al., 2026).

However, measuring whether an agent is *getting better* remains methodologically fragile.
Win rate in a stochastic card game is polluted by card draws, dice rolls, and turn order;
an agent's apparent improvement is easily confounded by uncontrolled changes in its prompt,
context, or tool surface; and a single aggregate rating can hide — or invent — structure in
a non-transitive deck metagame. Existing benchmarks evaluate self-evolution by tracking
performance across rounds, but typically without control arms that would attribute the
change to accumulated experience rather than to noise or configuration drift, and typically
collapsing performance into one scalar rating.

We introduce GITCG-Bench, a benchmark built on **Genius Invokation TCG** (GITCG), the
official card game of *Genshin Impact* (HoYoverse, 2022). GITCG is a two-player, turn-based,
zero-sum card game in which agents must reason over partially observable states, plan under
*two* compounding sources of stochasticity — stochastic card draws and per-round elemental
dice rolls that gate almost every action — integrate natural-language card effects with
numerical combat arithmetic over a 7-element reaction system, and adapt across rounds as
both players re-roll and re-draw. **[Figure 1 placeholder]** Unlike Pokémon TCG (one
energy-attachment decision per turn), GITCG makes dice allocation the central moment-to-moment
decision problem, and unlike arena battlers, every match is deck-constrained: each side
fields exactly 3 characters and a 30-card action deck, so strategic identity is strong and
matchup structure is rich — which is precisely what makes naive win-rate aggregation
misleading and motivates our cell-based evaluation discipline (§3.5).

GITCG-Bench evaluates LLM agents along three dimensions:

1. **Decision-making as authored strategy.** The tested side's in-match policy is a decision
   tree written *before* the match; its quality is audited per decision point from the
   execution trace — coverage gaps (states the tree does not handle and cedes to a fixed
   fallback) are separated from rule quality (dead-rule probes, zero-hit rules, validation
   violations, and counterfactual ablation verdicts) — rather than being read off a single
   match outcome (§3.4);
2. **Self-evolution** through cross-match decision-tree revision, measured against explicit
   control arms — no-reflection, shuffled-history, evidence-source (single- vs.
   cross-opponent), and resting controls — so that improvement is *attributable* to the
   accumulated evidence or not claimed at all (§3.3, §3.6);
3. **Harness and scaffold effects**, via independently ablatable authoring-harness
   components (rule-sheet and card-data injection, anchor stage, agentic modules, thinking
   channel, field vocabulary) and executor choices (fallback policy, coverage gates),
   separating scaffold contribution from backbone capability (§3.2, §4).

The benchmark is **label-free** (§3.4). We treat "no measurable criterion, no metric" as a
design axiom: every checkable item points to a computable criterion — the rule engine
(rules-as-code) and the static plan validator (exact), execution-trace counts
(engine-derived), same-seed paired statistics (statistical, with CIs), or the plan's own
stated predictions against realized outcomes (self-consistency, calibration). Win/loss is
never used as a correctness label. And because matchup strength is non-transitive,
GITCG-Bench **reports no single score**: results are matchup matrices, learning-curve
families with control-arm curves, and trace-level error vectors, each with confidence
intervals (§3.5).

**[TBD: one paragraph of headline experimental findings after Stage 1–2; e.g. rating spread
across backbones, whether any revision arm beats its no-reflection control, harness ablation
effect sizes; see §4.6 for pilot evidence.]**

Our main contributions are as follows.

- We introduce GITCG-Bench, the first benchmark for LLM agents on Genius Invokation TCG, a
  dice-driven TCG with compound stochasticity, in which the LLM acts as an offline
  *strategy author*: its in-match behavior is a machine-validated decision tree compiled
  before the match and executed deterministically, making every decision attributable and
  every revision falsifiable. The benchmark is released with a rules-as-code engine that
  doubles as an exact evaluation oracle, and its experiments run entirely in the
  oracle-free (engine-only) configuration.
- We propose a **control-arm longitudinal protocol** for self-evolution evaluation in which
  the only cross-generation channel is the executable decision-tree artifact and its
  engine-side match evidence, with frozen opponents, backbones, prompt suites, and pinned
  game-data versions — making "the agent improved" a falsifiable claim.
- We develop a **label-free, three-tier decision audit** (validation-time exact checks →
  trace-level coverage and dead-rule probes → counterfactual single-rule ablations judged
  on engine-side criteria) and a **cell-based statistical discipline** (win-rate claims
  within deck × opponent × turn-order cells, same-seed paired ladders, MDE-driven sample
  sizes, pre-registered hypotheses with Holm/BH correction) that replaces scalar ratings
  with matchup matrices and learning-curve families.

**[Table 1 placeholder — benchmark comparison. Preliminary, to be justified before submission.
Columns follow PTCG-Bench plus LFO (label-free oracles): IIR = imperfect-information reasoning,
LHP = long-horizon planning, TNI = text-numerical inference, SDM = strategic decision-making,
LSE = long-term self-evolution, MHS = modular harness support, SGI = single-game integration,
LFO = label-free oracles.]**

| Benchmark | IIR | LHP | TNI | SDM | LSE | MHS | SGI | LFO |
|-----------|-----|-----|-----|-----|-----|-----|-----|-----|
| ALE (Bellemare et al., 2013) | ✗ | ▲ | ✗ | ▲ | ✗ | ✗ | ✗ | ✗ |
| MiniGrid (Chevalier-Boisvert et al., 2023) | ▲ | ▲ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Procgen (Mohanty et al., 2021) | ✗ | ▲ | ✗ | ▲ | ✗ | ✗ | ✗ | ✗ |
| TextWorld (Côté et al., 2018) | ▲ | ▲ | ✗ | ▲ | ✗ | ✗ | ✗ | ✗ |
| ALFWorld (Shridhar et al., 2020) | ▲ | ▲ | ▲ | ▲ | ✗ | ✗ | ✗ | ✗ |
| MineDojo (Fan et al., 2022) | ▲ | ✓ | ▲ | ▲ | ▲ | ✗ | ✓ | ✗ |
| lmgame-Bench (Hu et al., 2025) | ▲ | ▲ | ▲ | ✓ | ✗ | ✓ | ✗ | ✗ |
| Orak (Park et al., 2025) | ▲ | ▲ | ▲ | ✓ | ▲ | ✓ | ✗ | ▲ |
| PokeAgent Challenge (Karten et al., 2026) | ✓ | ✓ | ▲ | ✓ | ▲ | ▲ | ▲ | ✗ |
| PTCG-Bench (Hua et al., 2026) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ▲ |
| **GITCG-Bench (Ours)** | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

---

## 2 Preliminary

### 2.1 Genius Invokation TCG

Genius Invokation TCG (GITCG) is a two-player, turn-based, zero-sum card game playable inside
*Genshin Impact* (HoYoverse) since version 3.3 (December 2022) and continuously expanded
since; our engine's card data covers the official pool up to version 6.5, comprising **146
character cards and over 560 action cards**. Complete rules are given in Appendix A; we
summarize the essentials here.

**Setup and objective.** Each player brings a fixed lineup of **3 character cards** and a
**30-card action deck** (at most 2 copies of any same-name card, and at most one
*Arcane Legend* card, which is guaranteed to appear in the opening hand). A player wins by
knocking out all three opposing characters; there is no life-total — damage attaches to
individual characters, so board development and attrition are permanent. Each character has
hit points (typically 10), an elemental affiliation among the seven elements (Pyro, Hydro,
Anemo, Electro, Dendro, Cryo, Geo), a weapon type, and a fixed skill suite: a Normal Attack,
an Elemental Skill, an Elemental Burst that requires and consumes a full Energy gauge
(2–3 points, charged mainly by Normal Attacks and Elemental Skills), and passive talents.
Exactly one character per side is *active*; only the active character can use skills and
receives most incoming damage, while the other two wait *on standby*.

**Elemental dice.** GITCG's defining mechanic — and its second source of stochasticity — is
the elemental dice system. At the start of every round, each player rolls **eight 8-faced
dice** (one face per element, plus a wild *Omni* face), with one free reroll of any subset.
Almost every action costs dice: a Normal Attack typically costs 1 die of the character's
element plus 2 dice of any type, an Elemental Skill 3 dice of its element, and an Elemental
Burst 3–4 dice plus Energy; dice do not persist across rounds. A wrong-colored roll can
cripple a planned turn, so dice management is the central moment-to-moment decision problem.
Two mechanisms soften bad rolls: **switching** the active character (1 die of any type) and
**elemental tuning** (discard one hand card to convert one die into the active character's
element) — both are themselves decisions with opportunity cost, which makes even "bad luck"
partially a skill test.

**Round structure.** A match proceeds in rounds of three phases. In the **Roll Phase** both
players roll and reroll their dice. In the **Action Phase** players alternate taking single
actions — use a skill, play an action card (a *fast action* that does not pass the turn),
switch character or tune dice, or *declare the end of the round*; the first player to declare
acts first in the next round, trading tempo for an earlier exit. In the **End Phase**,
summons, support cards, and statuses resolve in order and each player draws 2 cards. A match
typically lasts 4–8 rounds (capped at 15 in our engine), spanning on the order of a hundred
individual decisions per player.

**Elemental reactions.** Most elemental damage applies an elemental *aura* to the target
(Anemo and Geo damage never apply auras). Striking an aura with a reacting element triggers an
**elemental reaction**: e.g. *Vaporize*, *Melt*, and *Overloaded* amplify damage by +2
(*Overloaded* also forcibly switches the victim out); *Frozen* disables the victim's skills;
*Superconduct* and *Electro-Charged* splash piercing damage to standby characters; *Swirl*
spreads the element to the whole backline; *Crystallize* grants shields; *Burning*, *Bloom*,
and *Quicken* install delayed damage or damage-amplification engines (full table in
Appendix A.3, including the *Lunar* reaction variants introduced in version 6.x). Reactions
turn damage arithmetic into combinatorial planning: skilled play consists of sequencing aura
application and triggers across characters and across rounds.

**Action cards.** The 30-card deck is built from equipment cards (weapons, artifacts,
character-specific *talent* and *technique* cards), event cards (including *food* and
*elemental resonance* cards), and support cards (companions, locations, items) that persist
in a 4-slot support zone; many skills in turn create *summons* (up to 4) that act during the
End Phase. Card text is natural language with numerical parameters, and legality depends on
dice, zones, and board state — so play requires hybrid textual-numerical inference at every
step.

**Why GITCG is challenging for LLM agents.** GITCG combines (i) hidden information (the
opponent's hand and deck order), (ii) *double* stochasticity (deck draws plus per-round dice
rolls that gate the action space), (iii) a dynamically changing legal-action set driven by
dice, energy, zones, and card text, (iv) hybrid textual-numerical reasoning over a 7-element
reaction algebra with exact damage arithmetic, (v) long-horizon planning with compounding
consequences (bursts charge over rounds; characters, once lost, are gone), and (vi)
*source-world contamination* — the benchmark's rules conflict with the far larger corpus of
its host game (below). Finally, the deck-constrained format produces a strongly
non-transitive metagame: deck strength and counter relationships cannot be recovered from
mixed win rates, which any sound evaluation protocol must respect (§3.5). These properties
make GITCG a suitable environment for evaluating both strategic decision-making and
experience-based improvement.

**Source-world contamination.** GITCG is an *adapted-IP* card game: it reuses the
characters, elements, weapons, and presentation of *Genshin Impact*, but its ruleset is
self-contained and deliberately diverges from the main game. Overworld (main-game) combat
is real-time and gated by cooldowns and an energy gauge, with reactions that scale
multiplicatively with character stats; GITCG instead runs on an elemental-dice economy with
per-round energy, fixed +1/+2 reaction bonuses (Appendix A.3), no life totals (characters
have fixed HP), and TCG-only entities (summons, support cards, combat statuses, "declare
the end of the round") that have no main-game counterpart. For an LLM this is a severe case
of pretraining contamination: the pretraining corpus is dominated by host-game content —
guides, wikis, theorycrafting, and videos of the overworld and Spiral Abyss — which is
large and superficially relevant because names and elements match, so confident recall of
"Genshin values" actively contradicts TCG values. Uncorrected, this produces strong
hallucination: drafts import main-game costs, energies, and damage numbers, invent effects
that do not exist on the card, and reference characters and cards outside the deck. The
benchmark's answer is grounding, not hoping: the authoring harness always injects the full
card text and costs of both decks plus a game-rules sheet (§3.2), and the closed-vocabulary
validator turns the residual confabulations into machine-checkable errors (hallucinated
ids, dead rules; §3.4). Pilot evidence appears in §4.6 and the planned contamination probe
in §4.2. This adapted-IP setting distinguishes GITCG-Bench from corpus-native games: here,
contamination is an active distractor that grounding must correct, not merely a
benchmark-answer leakage risk to be audited.

> **[FIGURE 1 PLACEHOLDER — screenshots to be added manually.]**
> Composite figure, modeled on PTCG-Bench Figure 1. Left: an annotated character card
> (`figures/fig1-character-card.png`: name, HP, element, Normal Attack / Elemental Skill /
> Elemental Burst with dice and Energy costs). Right: an annotated in-game board
> (`figures/fig1-board.png`: both players' active/standby characters with HP, Energy and
> auras; hand; elemental dice tray; summon and support zones; deck and round counter).
> Caption (draft): *Figure 1: Overview of the GITCG-Bench environment. Left: a character card
> annotated with HP, element, and skill costs in elemental dice and Energy. Right: the
> two-player board; agents observe their own hand and dice plus public board state, while the
> opponent's hand and deck order remain hidden.*

### 2.2 LLM Agent Formalization

By absorbing the opponent policy into the environment dynamics, a GITCG match can be modeled
as a partially observable Markov decision process (POMDP): at step $t$ the executing side
receives a player-view observation $o_t$ (its own hand, dice, and the public board, rendered
from the engine's `exposeState`), while the opponent's hand and deck order remain hidden. The
match outcome (win/loss) arrives only at the end.

GITCG-Bench instantiates the agent as a **two-stage author–executor system**. The in-match
policy is not a live LLM call; it is a *plan* — a declarative decision tree authored offline:

$$
\varphi = \mathcal{A}_{\theta,\eta}(\mathrm{spec}),
$$

where $\mathcal{A}$ is the authoring operator (the LLM backbone $\theta$ plus an authoring
harness $\eta$: a fixed game-rules sheet, full card text and costs of both deck lists,
schema spec, few-shot examples, opponent context) and $\mathrm{spec} = (\text{deck code},
\text{opponent context} \in \{\text{mirror}, \text{known deck}, \text{unknown deck}\},
\text{game-data version})$. The artifact $\varphi$ (`GamePlanV1`) is a priority-ordered
rule list over a closed vocabulary of observable fields: opening sub-policies (initial
active character, mulligan, dice reroll), optional conditional *phases* whose rules prepend
to the global chain when active, and a global rule chain; each rule pairs a `when` condition
over engine-verified state fields with a `then` action specification and carries a
human-readable `reason`. A static validator rejects plans that reference unobservable state
(e.g. opponent hand content), hallucinate character or card ids outside the deck and the
pinned data version, or violate the schema; authoring failure after bounded repair is
recorded, never silently corrected.

At decision step $t$ a deterministic executor maps the observation to an action by scanning
the applicable rules in priority order and taking the first whose conditions hold and whose
action specification matches at least one legal engine candidate:

$$
a_t = \pi_\varphi(o_t) := \mathrm{exec}(\varphi, o_t),
$$

with $\mathrm{exec}$ deterministic given $\varphi$ and the game seed; if no rule matches,
the fixed fallback policy (by default `conservative`; `baseline` is reserved for contrast
arms) acts and the decision point is traced as a *coverage gap*. The LLM never sees $o_t$
during play.

Self-evolution is revision of $\varphi$ across generations. The plan plays a batch of
matches in generation $m$; its execution traces $\tau_m$ (per-decision-point plan traces plus engine state logs) are reduced to engine-side evidence, and
an evolution operator under test produces the next artifact:

$$
\varphi_{m+1} = \mathcal{E}\big(\tau_m, \varphi_m, I_m\big),
$$

where $\mathcal{E}$ denotes the revision operator (evidence-grounded reflection with
per-rule verdicts; patch-merge with static replay verification; where enabled, a mechanical
selection gate over candidate revisions), and $I_m$ is auxiliary read-only information
(coverage/fallback trends, per-rule hit and dead-rule counts, declare-end share, zero-hit
rule alerts; §3.3, §3.6). Non-evolving agents are the special case $\mathcal{E} =
\mathrm{id}$.

This formulation makes the benchmark's central measurement problem explicit. The quantity
of interest is not the within-game return $J(\theta,\eta) = \mathbb{E}_\pi[\sum_t r_t]$
alone, but whether $\mathcal{E}$ produces $\Delta_m > 0$ *attributable to the revision
evidence* — measured under frozen $(\theta, \eta)$, frozen opponents, and a pinned
game-data version, and reported within cells (a scalar $J$ is ill-defined across
non-transitive matchups; §3.5). GITCG-Bench therefore operationalizes "improvement" as a family of within-cell differences — win rate, coverage and fallback counts, rule-level probes (`thenMiss`, zero-hit), and ablation-verdict statistics — over generations, each against control arms in which components of
$\mathcal{E}$ are ablated (§3.3).

---

## 3 GITCG-Bench

GITCG-Bench evaluates LLM-based agents in Genius Invokation TCG along three dimensions:
(i) decision-making as *authored strategy* — the quality of a decision tree written offline,
audited per decision point during deterministic execution under imperfect information and
compounding stochasticity; (ii) attributable self-evolution through evidence-grounded
revision of the decision tree across generations; and (iii) the contribution of the
authoring harness and executor design beyond backbone capability. This section describes
the game environment, the authoring and execution interface, the longitudinal protocol with
its control arms, the label-free oracle and audit system, the statistical discipline for
win-rate claims, and the decision-tree revision mechanisms under test.

### 3.1 Benchmark Environment

**Engine.** GITCG-Bench is built on `@gi-tcg/core`, an open-source (AGPLv3)
implementation of Genius Invokation TCG in TypeScript. The engine is a state machine that
advances a match through phases (`initHands → initActives → roll → action → end → gameEnd`)
by applying mutations to an immutable state tree and dispatching events to triggered
skills; every card in the official pool is implemented as code in a builder DSL
(`@gi-tcg/data`, 146 characters and 560+ action cards as of data version 6.5, with multiple
historical balance versions resolvable). Two properties make the engine central to the
benchmark beyond mere execution: *rules-as-code* — legality, costs, the full
elemental-reaction table, and state consistency are machine-checkable facts, giving the
benchmark an exact oracle (§3.4) with no human annotation; and *determinism* — the engine
accepts explicit random and shuffle seeds, and a plan together with a seed reproduces a
byte-identical action sequence, which underpins same-seed paired ladders and
counterfactual rule ablations (§3.4, §3.5). Match execution is engine-speed (seconds per
game, batched with concurrency), which is what makes the sample sizes and multi-generation
protocols of §3.3/§4 affordable; the previous interactive design — a live LLM taking every
decision over an RPC session, ≈38 minutes per game in practice — is superseded (§C.7). A
web frontend and headless runner support replay, debugging, and batch execution. **[Figure
2 placeholder: engine/replay UI screenshot, `figures/fig2-replay-ui.png`.]** Opponents are pluggable frozen policies: fixed heuristic baselines, MCTS (legacy), and other authored plans (each written once and never revised). Runs pin a game-data version (`gameVersion`); plans carry their version, and evidence/plan mismatches fail fast or are flagged with `--force`. Score-based oracles and external NN baselines are not part of the current experimental configuration (Appendix C.6).

**Deck pool.** A fixed pool of tournament-grade decks spanning distinct strategic
archetypes (burst combo, summon-based ramp, attrition/control, midrange), drawn from the
companion gold-match dataset; pilot runs use eight decks (Appendix B). Mirror matches within
one deck are the default controlled setting; the full pool supports cross-deck and
matchup-matrix evaluation.

**State, rules, and action spaces.** GITCG-Bench separates private, public, and global
state to preserve imperfect information: the executor — and therefore the plan — observes
the player-view state, i.e. its own hand and dice plus the full public board, while the
opponent's hand composition and deck order remain hidden (publicly revealed opponent cards
are tracked as revealed information). The plan's `when` vocabulary is restricted to exactly
this player-view state by a closed field whitelist (Appendix C.2), so rules cannot
condition on information the side does not have. At each decision point the engine exposes
the *legal action set* with engine-computed previews (required costs, auto-selected dice,
damage, `causeDefeated` kills, reactions); rules match against these candidates, and the
chosen action is executed by the engine. A single game turn may contain several decision
points (fast actions do not pass the turn), and a match spans on the order of a hundred
decision points per player, each recorded in the plan trace (§3.4).

### 3.2 Authoring and Execution Interface

As shown in Figure 3 **[placeholder: pipeline diagram, `figures/fig3-loop.png` — may be
drawn rather than screenshotted]**, GITCG-Bench separates *authoring* (offline, per deck ×
opponent context, a small number of LLM calls) from *execution* (online, per match,
deterministic and LLM-free).

**Authoring.** The authoring harness renders a spec into a prompt: a fixed game-rules sheet
(round/resource mechanics, action cost tables, fast vs. combat actions, the elemental
reaction table, damage formulas), full card text and costs for both deck lists (extracted
from `@gi-tcg/data`), the plan schema specification, and fixed few-shot examples — plus the
opponent context (`mirror`, `known_deck`, or `unknown_deck`; plans written against an
unknown opponent receive no opponent list). Optional harness stages are ablatable: a
two-phase **anchor** mode first produces a strategy anchor (archetype judgment, kill math,
combo lines, risk triggers) that conditions the plan; an **agentic** mode (`--turns N > 1`)
runs a bounded author loop with on-demand evidence modules and draft–validate–feedback
cycles before finalizing, while `--turns 1` (one-shot) is the minimal contrast arm; the
reasoning (thinking) channel can be toggled. Outputs are validated (§3.2, "Validation")
with a bounded repair loop; author, sampling parameters, anchor usage, and game-data
version are recorded in the artifact. One authoring run is one independent LLM call or
bounded session — there is no live match-time LLM state, so token cost and latency are
paid per generation, not per decision. The rule sheet and full card text are grounding, not decoration: they are the protocol's answer to source-world contamination (§2.1) — without them, models import host-game values into rules, which the validator then rejects as dead or hallucinated.

**Artifact.** The authored plan (`GamePlanV1`) is a declarative decision tree: opening
sub-policies (`chooseActive` / mulligan / dice reroll), optional conditional phases, a
global priority-ordered rule chain, a mandatory fallback policy, and a mandatory pre-game
prediction block (win-rate estimate, expected rounds, confidence, key threats) that feeds
calibration scoring. Each rule is `{priority, when[], then, reason}`: `when` conditions
compare whitelisted player-view fields (`self.active.hp`, `opponent.active.aura`,
`dice.pyro`, `hand.hasCard.<defId>`, `opponent.threat.lethal`, …) with comparison
operators or dynamic `$field` references; `then` is an action specification matched against
the engine's legal candidates — `useSkill` (normal / elemental skill / burst, optional
`kills`, `damage_min`, `prefer_reaction` filters), `playCard` (by card definition id or
tag), `switchActive`, `elementalTuning`, `declareEnd`. Table 2 summarizes the artifact
(full DSL in Appendix C).

**[Table 2 — decision-tree artifact (`GamePlanV1`) summary; see Appendix C for the complete
DSL.]**

| Component | Role | Validation gate |
|-----------|------|-----------------|
| `context` | deck code; opponent kind (mirror / known / unknown); game version | deck resolvable in the pinned data version |
| `predictions` | pre-game win-rate / rounds / confidence / threats (calibration) | required; numeric ranges |
| `opening` | chooseActive / mulligan / reroll rule chains | character/card defIds in deck roster |
| `phases` | conditional rule groups prepended while active | phaseId references closed |
| `rules` | global priority-ordered decision chain | priority unique per chain; `when` ⊆ whitelist |
| `fallback` | `conservative` (default) / `declare_end` / `baseline` (contrast only) | required |
| `reason` | per-rule human-readable rationale | enters trace & reflection attribution |

**Validation.** Plans are checked in three layers (Appendix C.4): structural (schema,
enums, required fields), closed-vocabulary (every `when` field path must be in the
whitelist of observable player-view fields; every operator and action case in its enum),
and semantic (every character/card id exists in the pinned data version and belongs to the
deck roster; phase references closed; predictions valid). Mechanical defects are
auto-repaired (numeric normalization, array coercions, target normalization) and the repair
counted; an empty plan (zero rules) is a hard error, not a legal "empty tree". Lint flags
shadowed rules (a rule whose condition set is implied by an earlier one), duplicated
conditions, and self-contradictory rules. Validation issues, lint findings, and repairs are
recorded per authoring attempt as an authoring-quality signal.

**Execution.** The executor (`PlanPlayerIO`) implements the engine's player interface over
five methods — `action`, `chooseActive`, `switchHands`, `rerollDice`, `selectCard` — and
resolves each decision point by scanning the applicable rules in priority order (active
phase rules first, then the global chain) against the legal candidates and engine previews.
Its rules: (i) it reads only the player-view state delivered to it — never god-view state,
so plans cannot leak hidden information by construction; (ii) it never throws — any
internal exception (field evaluation, action mapping) is caught, recorded in the trace, and
routed to the fallback, so matches always finish; (iii) it is deterministic — tie-breaks
are fixed and no `Math.random()` enters, so plan + seed reproduce byte-identical action
sequences; and (iv) every decision point emits one trace record (Appendix E). If no rule
matches, the fallback policy acts: `conservative` (cheapest legal action, default),
`declare_end` (declare the end of the round when legal), or `baseline` (delegate to a fixed
heuristic policy — accepted for legacy plans but not recommended for measured arms, because
it masks coverage gaps). Fallback-driven decisions are counted separately from rule-driven
ones in every aggregate.

Two harness surfaces are independently ablatable: (i) the **authoring scaffold** —
game-rules/card-data injection, few-shot examples, anchor stage, agentic turns, thinking
channel, and field-vocabulary size; and (ii) the **executor surface** — fallback policy,
coverage gates, and portfolio routing (§3.6). Unless otherwise specified, all compared
agents share one harness: fixed system prompts, schema, validation, retry policy, and
decoding temperature — the *tested-side freeze* that makes longitudinal comparison
meaningful (§3.3).

> **[FIGURE 3 PLACEHOLDER — pipeline diagram, `figures/fig3-loop.png`.]**
> Caption (draft): *Figure 3: the GITCG-Bench author–execute–revise pipeline. Spec (deck
> lists, rules sheet, opponent context) → offline authoring (one-shot or bounded agentic
> loop, optional anchor stage) → three-layer validation with bounded repair → the
> `GamePlanV1` decision tree → deterministic batch execution against frozen opponents, every
> decision point traced → engine-side evidence reduction (coverage/fallback counts, threat points,
> `thenMiss`/zero-hit probes) → reflection with per-rule verdicts → patch/draft
> revision, statically replayed → optional mechanical selection → the next generation's
> plan. The LLM appears only in the authoring and reflection boxes.*

### 3.3 Longitudinal Evaluation Protocol

GITCG-Bench evaluates whether self-evolving agents improve through accumulated match
experience — and, crucially, whether the improvement can be *attributed* to that
experience. Play is organized into **generations**: in generation $m$ the current plan
$\varphi_m$ plays a batch of complete matches in the target matchup; between generations an
evolving agent may revise the plan from the batch's engine-side evidence. The protocol
rests on four pillars:

**Single memory channel.** The *only* cross-generation carrier is the executable plan
artifact $\varphi_m$ (with its lineage chain via `parentPlanId`) plus the match evidence
that revision consumes. Every LLM call — authoring and reflection — runs in a **fresh
process and conversation**; chat-history carryover is prohibited. Memory erasure is
therefore trivially implementable (freeze $\varphi_0$; inject another matchup's evidence),
which is what makes the control arms below well-defined.

**Frozen everything else.** The opponent is a frozen policy — a fixed heuristic baseline, a
fixed MCTS checkpoint, or a plan authored once and never revised — and the tested side is
frozen too: identical backbone, prompt suite, schema, validation, and decoding temperature
across generations, with the plan artifact as the only free variable. Reflection uses the
*same* backbone as authoring (a different model would introduce a second free variable).
The game-data version is pinned for the whole run (plans carry `context.gameVersion`;
mismatched evidence fails fast or is explicitly flagged), preventing rules written against
one balance version from silently leaking into another.

**Engine-only evidence (default).** Every run of the benchmark uses the oracle-free
configuration: revision evidence and measurement come exclusively from engine-side facts
(§3.4 O1–O5), and a startup leakage assertion excludes score-based attribution artifacts
from evidence runs. This is the protocol's default, not a control arm — the control arms
below ablate components of the *evolution operator*, not the evidence channel.

**Control arms.** Self-improvement claims are only made against ablations of the evolution
operator $\mathcal{E}$:

| Control arm | Operation | Falsification target |
|-------------|-----------|----------------------|
| No-reflection | $\varphi$ frozen at generation 0 ($\mathcal{E} = \mathrm{id}$) | "Improvement" should disappear |
| Shuffled-history | Revise from another matchup's evidence | Tests evidence selectivity / relevance |
| Evidence-source (single- vs. cross-opponent) | Revision evidence from one opponent (mirror) vs. merged evidence from 2–3 opponents | Tests whether narrow evidence overfits the evidence opponent (generalization) |
| Resting control | Generation-0 plan frozen but re-tested on the same batches every generation | Separates self-evolution from re-test regression / measurement noise |
| Mechanical selection (planned) | Candidate revisions verified and selected by a mechanical gate (engine-only judging + same-seed paired outcome statistics) instead of by the LLM | Isolates the selection step (RQ2b) |
| Scaffold off | No anchor / one-shot / thinking off / reduced field vocabulary (RQ3 variants) | Attributes scaffold effects |

Claims of self-improvement without control arms are treated as unfounded by construction.

**Round structure.** The same matchup repeats for K generations (K ≥ 5 recommended, ≤ 9 in
the pilot protocol; see the stop rule below), matchup order is randomized to measure
interference, held-out matchups never participate in revision (transfer evaluation, §4),
and spaced re-tests are inserted to detect catastrophic forgetting (retention evaluation,
§4). Turn order alternates within every cell (§3.5). **Seed policy.** Within a generation,
arms that are compared play identical seed ladders — same-seed pairing for variance
reduction on within-generation arm comparisons; across generations, fresh seed sets are
used, so that a plan cannot overfit one draw/dice ladder, and generalization is measured by
fresh-seed re-tests. Engine determinism makes any claimed arm difference auditable by
re-running both arms on the same ladder.

**Evidence and measurement opponents.** Evidence generations may rotate across 2–3
opponents (cross-opponent evidence compensation), with per-opponent grouped statistics in
the reflection input so one majority opponent cannot dilute another's signal; the
measurement cells for generation-level claims stay fixed (same opponents, same seed
ladders), and separate generalization batches run against held-out opponents that never
feed revision. **Saturation stop rule.** A main ladder stops at the generation where
evidence saturates: win rate plateaued across ≥3 generations *and* single-rule ablation
verdicts are all inconclusive (effects below the N ≥ 20 noise floor) — the pilot protocol
stopped at 9 generations; saturation is treated as a signal to change measurement (§4.6),
not as evidence that the plan is exhausted.

### 3.4 Label-Free Oracles and Decision Audit

Match outcomes are polluted by dice, draws, and turn order, so GITCG-Bench never uses
win/loss as a correctness label — only as an input to reflection and to within-cell
statistics. Every scored item instead points to a computable, annotation-free criterion,
and in the oracle-free configuration every such criterion is an engine-side fact:

| # | Criterion | What it can judge | Nature |
|---|-----------|-------------------|--------|
| O1 | Rule engine (rules-as-code) | Legal action sets, costs, previews, reaction table, state consistency | Exact |
| O1b | Static plan validator + lint | Closed-vocabulary compliance, hidden-information leakage (rules on unobservable fields), hallucinated ids, dead rules, shadowing/contradiction, empty-plan gate | Exact |
| O2 | Execution trace (engine-derived) | Per-decision coverage vs. fallback, per-rule hits, `thenMiss` (rule fired but no legal candidate matched), zero-hit rules, declare-end share | Exact counts |
| O3 | The plan's own claims (self-consistency) | Pre-game predictions vs. realized outcomes (calibration); reflection verdicts vs. their counterfactual ablation results (supported / refuted / inconclusive) | Exact against the artifact's own words |
| O4 | Counterfactual single-rule ablation | Whether a specific rule change (a reflection verdict) is responsible for a measured difference: base vs. single-rule-changed plan on the same seed ladder | Statistical (N ≥ 20, CIs) |
| O5 | Population & paired statistics | Same-seed arm deltas within cells, mirror win rates, matchup matrices, calibration curves | Statistical (CIs) |

**Engine-only evidence discipline.** All revision evidence and all reported quantities come
from O1–O5. The protocol is explicit about excluding score-based attribution: a startup
**leakage assertion** scans every evidence run directory (including `game-*`
subdirectories) and refuses to start if any oracle back-computation artifact
(`plan_eval*.json`) exists there — hygiene is asserted, never assumed — and the exact
prompt sent to the LLM is archived per run for a machine-checkable leak audit. LLM-generated
narrative (reflection text, transcripts) never enters any in-loop criterion; in-loop
judging consumes only engine facts and paired outcome statistics. Score-based oracles —
an external neural-network checkpoint or search-based (ISMCTS) attribution — exist in the
codebase but are **not part of the current experimental configuration** (Appendix C.6);
consequently no reported number in this paper is derived from a score-based model.

**Three-tier audit.** Each match's plan trace is annotated by a three-tier audit, which
respects the design principle that no exception-free local criterion for strategic
optimality exists: local checks may judge information use and validity (exception-free) and
generate sampling clues (never scored); all strategic judgment is deferred to
counterfactual simulation. **Tier 1 — information use and validity (exact).** Because
rules are compiled against a closed vocabulary of observable fields, information-use
violations are *unrepresentable by construction*: a rule conditioning on the opponent's
hand would be rejected at validation, and hallucinated character/card ids fail the
semantic check against the deck roster and data version. At runtime the remaining
machine-checkable items are counted: `thenMiss` dead-rule probes, zero-hit rules (never
fired), and validation issues per authoring attempt. **Tier 2 — strategic judgment (scored
only after counterfactual verification).** Reflection verdicts (`keep` / `revise` /
`remove`) are each required to state a falsifiable claim, which is verified by a
counterfactual ablation arm — the base plan replayed against the single-rule-changed plan
on the same seed ladder — with the outcome classified supported / refuted / inconclusive by
the engine-side judging rules of Appendix D (a confusion gate on coverage/fallback, a
`thenMiss`-zeroing criterion for revise claims, and a within-cell WR interval at N ≥ 20
with a minimum effect). Flag rates alone are always reported as "unverified". **Tier 3 —
behavioral and morphological profile (descriptive, never scored).** Plan shape (rule
counts per scope, phase usage), rule hit heatmaps, declare-end share across generations (a
"turtling" monitor), and fallback clustering by (active character × round) localize
coverage-gap concentrations without labeling any play style right or wrong.

### 3.5 Win-Rate Statistics and Metrics

**Cell discipline.** All win-rate (WR) comparisons are made exclusively within
**(own deck × opponent deck × turn order)** cells — the smallest unit at which WRs are
comparable, since deck strength and counter relationships cannot be separated from mixed
WRs, and the game is non-transitive. Within a cell, comparisons across generations
(learning curves), across control arms, and across models are valid; across cells, nothing
is merged, averaged, or compared. Mirror matches are the special case of identical decks,
with the first-move advantage baseline calibrated by fixed-policy self-play in the same
cell (a measured baseline with CI, not an assumed 50%). Aggregate presentation is always a
matchup matrix or a learning-curve family; cross-model tournaments additionally report
Glicko-2 ratings *together with* structural diagnostics (transitive/cyclic decomposition,
spin-top analysis) that mark which parts of a rating order are trustworthy — a rating is a
descriptive summary of a fixed pairing schedule, never a substitute for cell-level claims,
and **no single scalar "self-improvement score" is ever synthesized.**

**Sample sizes by MDE.** Every reported WR carries a confidence interval (binomial SE
$\sqrt{p(1-p)/n}$); interval-free WRs are not reported. Engine-speed execution makes games
cheap, so budgets are set generously (pilot batches run 10–100 games per arm per
generation; confirmatory plans target ≥50–100) and by inverting the target minimum
detectable effect. Within-generation arm comparisons use same-seed paired ladders (paired
deltas with CIs); key generation-level claims require N ≥ 20; and directional rule-ablation
verdicts require N ≥ 20 with a minimum effect (default ±3 pp) to be conclusive — effects
below this floor are reported as inconclusive rather than as null results. Confirmatory
claims follow a pre-registered primary hypothesis; multiple comparisons are controlled with
Holm (FWER) for global confirmatory conclusions and BH (FDR) for multi-cell discoveries,
with exploratory results explicitly marked.

**Metrics.** GITCG-Bench reports complementary metric families, never a composite; every
family below is engine-computed:
(1) within-cell win rate vs. calibrated baselines and vs. control arms (primary, with CIs;
paired same-seed deltas where applicable);
(2) **coverage and fallback** — per-decision rule coverage, fallback rate, zero-hit rules,
`thenMiss` dead-rule probes, and fallback clusters — the engine-side decomposition that
separates *coverage gaps* (states ceded to fallback, concentrated clusters) from *rule
quality* (dead rules, rules that never match, abortive rules);
(3) **rule-level repair signals** — `thenMiss`-zeroing (a revised rule that no longer
fires abortively), zero-hit elimination, and counterfactual ablation verdict rates
(supported / refuted / inconclusive) per generation;
(4) authoring quality — validation issue counts, lint findings, repair counts, and
closed-vocabulary violations per plan;
(5) prediction calibration (Brier score and binned curves) of the plan's mandatory
pre-game predictions;
(6) behavioral/morphological descriptors (Tier 3) across generations — including the
declare-end share ("turtling" monitor) and rule-set size; and
(7) interaction cost — LLM tokens and wall time per generation (authoring + reflection;
zero at match time).

### 3.6 Decision-Tree Revision Mechanisms Under Test

The evolution operator $\mathcal{E}$ is the *mechanism under test*, not part of the
measurement instrument: every component below maps onto a control arm of §3.3, and fitness
signals come only from the engine-side criteria of §3.4 — within-cell WR,
coverage/fallback, rule-level probes, and ablation verdicts — never from an LLM judge and
never from a score-based model. The default configuration grafts the following components
onto the plan artifact:

- **Evidence-grounded reflection (main frame).** Per generation: batch trace aggregation →
  engine-side evidence extraction (fallback decision points with state digests, capped per
  game and per run; lethal-threat decision points via the engine-derived `opponent.threat`
  readings — the only quantitative defensive anchor without a score-based oracle; a full
  per-decision-point digest with a line budget in which anomaly rows are never dropped;
  statistical anchors: zero-hit rules, per-rule hits, declare-end share, fallback clusters
  by active character × round) → one LLM reflection call (same backbone as authoring) that
  emits a prediction post-mortem and per-rule verdicts — `keep` / `revise` / `remove` —
  each with a falsifiable claim and small-sample discipline (no directional claims below
  N = 10), plus a revised plan (a full draft or a patch). Revision operators echo the EoH
  operator families (M1-style local refine through rule patches; E1-style re-derivation
  through full drafts); lineage is tracked by `parentPlanId`, and variants are kept to a
  handful.
- **Patch protocol (sectioned, auditable updates).** Revisions may be submitted as
  op-level patches (add/remove/edit a rule, retune a condition) that are merged
  server-side into the current tree; every merge is re-verified by a **static replay** over
  the historical trace decision points (hit-matrix diff plus per-op counterfactual
  assertions classified as fixed / partial / ineffective / no-target). Whole-draft
  overwrites are permitted only with an explicit confirmation flag once patches are
  pending. Rule keys are stable across scopes and layers
  (`global:<priority>`, `phase:<phaseId>:<priority>`, portfolio layer prefixes), so
  verdicts, trace keys, and ablations always refer to the same object.
- **Agentic harness (bounded author/reflect loop).** The optional agentic mode lets the
  model request on-demand evidence modules (decision_detail, rule_drilldown,
  fallback_report, game_summary, plan_simulate, …) and iterate draft → validation feedback
  → final before committing; the one-shot mode (`--turns 1`) is the minimal-intervention
  contrast arm. Loop behavior is logged (drafts, patches merged, gated finals, protocol
  errors, salvaged reasoning-only turns, token and wall-clock totals) and is itself a
  measured quantity.
- **Two-layer portfolio composition.** A deck may carry a *General* decision tree plus
  optional *Single-matchup* trees; at match time the executor routes by opponent deck code —
  the matching Single tree when one exists, otherwise the General tree (k = 2 routing).
  Layer prefixes keep per-layer attribution: evidence spread across ≥2 opponent groups
  suggests revising the General tree; evidence concentrated in one group suggests the
  matching Single tree.
- **Mechanical selection loop (planned).** When multiple candidate revisions are produced
  (K = 2–4), every candidate is verified (engine-only judging plus same-seed paired outcome
  statistics) and a mechanical rule selects the trunk revision — *generate N → verify all →
  mechanical selection* — following the verifier-selected self-training paradigm of Salas
  (2026). The current implementation is single-candidate (generate-1 → verify-1, the LLM
  self-selects its one revision); the mechanical selector is under development and will be
  compared against LLM self-selection as an arm pair.
- **Anchor authoring (ablatable scaffold).** The two-phase anchor mode conditions plan
  authoring on an explicit strategy anchor (archetype judgment, kill math, combo lines,
  risk triggers); whether it helps is a per-model empirical question (§4.4, §4.6).

Two v0.1 mechanisms were dropped rather than adapted: the free-text knowledge artifact
(`LLMDeckKnowledge` with EoH-style text operators) is superseded because text revisions are
not executable and therefore not falsifiable — pilots showed knowledge-text updates with no
detectable WR contribution, whereas rule-level verdicts became directly verifiable by
ablation; and large-population elitist truncation is dropped because its per-candidate
evaluation budget conflicts with the MDE discipline of §3.5. Component-by-component
introduction (reflection only → + patch protocol → + agentic harness → + portfolio → +
mechanical selection) turns each addition into a new controlled experiment. Implementation
details are given in Appendix D.

---

## 4 Experiments

> **[TBD — confirmatory runs not yet executed under the final protocol. This section fixes
> the research questions, the experimental matrix, and the analysis plan (the
> pre-registration skeleton). Numbers in §4.6 are pilot evidence from internal, unreleased
> runs of the oracle-free configuration and carry the caveats listed there. Rule-level
> error rates reported in earlier drafts from score-based (NN/ISMCTS) attribution are
> withdrawn; every number cited here is engine-computed. RQ wording is stable; model lists
> and budgets are provisional.]**

We plan experiments to answer the following research questions:
**(RQ1)** Can GITCG-Bench resolve strategic-capability differences among LLM backbones in
one-shot decision-tree authoring under a fixed harness and controlled (mirror-match)
conditions?
**(RQ2)** Can GITCG-Bench measure *attributable* self-evolution over sequential plan
generations — does evidence-grounded revision beat its no-reflection control within a
cell, on within-cell WR and on engine-side rule-quality metrics (`thenMiss`, zero-hit,
coverage held)?
**(RQ2b)** Does mechanical (verifier-selected) candidate selection beat LLM self-selection?
(planned; §3.6)
**(RQ3)** How much do authoring-harness scaffolds (rule-sheet/card-data injection, anchor
stage, agentic turns, thinking channel, field vocabulary) and executor choices (fallback
policy, coverage gates) affect measured plan quality?
**(RQ4)** Do portfolio composition, evidence-source breadth, and revision mechanisms
transfer to held-out matchups and fresh seeds, and do acquired corrections survive spacing
(retention)?

### 4.1 Experimental Setup

**LLM backbones.** **[TBD: final model list. Pilots used a deepseek-v4 flash/pro tier, a
kimi-k2.6 tier, glm-5.x tiers, and a minimax tier, all through OpenAI-compatible gateways.
Authoring and reflection are one-shot offline calls, so cost is dominated by per-generation
tokens rather than per-game tokens.]** Non-LLM references: random (uniform over legal
actions), a fixed heuristic baseline policy, MCTS checkpoints (legacy), and fixed authored
plans — used for paired comparison only, never as absolute ground truth (fixed-policy
biases, e.g. skewed mirror win rates on specific decks, are on record). Score-based models
(external NN baselines, search-based attribution) are outside the current experimental
configuration by design (§3.4, Appendix C.6).

**Match budget and roadmap.** Engine-speed execution removes the game-count bottleneck
(≈1 s per game, batched with concurrency); budgets are set by MDE (§3.5), with ≥50–100
games per arm per generation for confirmatory comparisons and N ≥ 20 for key
generation-level claims. Stage 0 (engineering) is complete as of v0.3: plan authoring /
validation / batch execution / reflection / ablation CLIs, the engine-only evidence arm
with its leakage assertion, two-layer portfolios, and version pinning. Stage 1: the
*minimal self-improvement experiment* — single matchup, K ≤ 9 generations, revision on/off
(+ evidence-source and resting controls), fresh-seed re-tests per generation; the primary
comparison is the within-cell same-seed paired delta of WR and engine-side rule-quality
metrics, aggregated over generations (pre-registered; a single primary contrast). Stage 2:
matchup matrix + cross-opponent evidence rotation + held-out generalization + portfolio
routing + harvest/holdout hygiene + the mechanical selection loop (in development).
Stage 3: full report and cross-model rating tournaments. **[TBD: exact K, matchup
identities.]**

**Evaluation configuration.** Unless stated otherwise: mirror matches; turn order alternated
every game; fresh process per LLM call; same harness per arm; fallback fixed per arm
(`conservative` for measured arms; `declare_end` variant studied as an arm; `baseline`
only as a contrast arm, per the purity rule — it masks coverage gaps); engine-only evidence
with the leakage assertion on every reflection run; data version pinned; all configuration
emitted with every run in `config.json` (Appendix E).

### 4.2 Backbone Strategic Capabilities (RQ1)

**[TBD. Planned analysis: per-backbone authored plans compared in within-cell WR against
fixed anchors (heuristic baseline, fixed plans) and in plan-vs-plan mirror cells;
engine-side trace metrics (coverage, fallback, zero-hit rules, `thenMiss`); authoring
quality (validation issues, repairs); calibration of pre-game predictions. Hypothesis
(exploratory): frontier backbones separate from cost-efficient ones more sharply on
trace-level and rule-quality metrics than on WR; rankings correlate only weakly with static
benchmarks (LiveBench, GPQA), replicating the PTCG-Bench dissociation. Pilot round-robin
matrices across 8 decks already exhibit the required discrimination — two backbones
produced nearly inverted 36-cell orderings (§4.6). A planned contamination probe — a companion closed-book card-world-knowledge suite (456 items over the full card pool, no data access) plus adversarial *overworld-vs-TCG* pairs whose correct values differ between the host game and GITCG — would quantify the source-world pollution of §2.1.]**

### 4.3 Attributable Self-Evolution (RQ2)

**[TBD. Pre-registered primary hypothesis (Stage 1): the revision-on arm achieves a higher
within-cell WR and lower `thenMiss`/zero-hit counts than the no-reflection arm over K
generations on fresh seeds, without sacrificing coverage to fallback. Secondary:
calibration error decreases (revision-on) and is flat (no-reflection); declare-end share
does not drift upward ("turtling" monitor); reflection verdicts verify as supported at a
rate above chance on counterfactual ablation. No self-evolution claim will be made on any
arm lacking its control. Figure placeholder: learning-curve family (WR, coverage, fallback,
`thenMiss`, verdict outcomes) over generations, control arms with CIs.]**

### 4.4 Harness and Scaffold Ablation (RQ3)

**[TBD. Planned arms: full scaffold; no rule-sheet/card-data injection; anchor on/off;
agentic vs. one-shot authoring/reflection; thinking on/off; reduced field vocabulary;
fallback policy choice (`conservative` vs. `declare_end` vs. `baseline`-contrast); coverage
gates. Planned table modeled on PTCG-Bench's harness-ablation table: per-arm within-cell WR
delta, coverage and fallback deltas, `thenMiss`/zero-hit counts, authoring repair counts.
Pilot evidence (§4.6): rule-sheet and card-data injection made dice conditions and kill
filters routine; declare-end discipline plus full-digest reflection moved coverage
70.6% → 96.8% and fallback 29.2% → 3.3% in one cycle; and a 1,280-game anchor experiment
showed a large model × arm interaction on WR with no coverage penalty for either arm.]**

### 4.5 Portfolio, Evidence Breadth, Selection, Transfer, and Retention (RQ4)

**[TBD. Stage-2 pre-registered hypotheses: (a) cross-opponent evidence (2–3 opponents)
generalizes to held-out opponents better than mirror-only evidence (pilot signal: §4.6);
(b) portfolio routing (General + Single) improves mixed-opponent evaluation over
General-only; (c) transfer — engine-side rule quality on held-out matchups improves vs. the
generation-0 plan; (d) retention — corrections survive ≥3 intervening matchups vs.
immediate re-test; (e) mechanical selection over K candidate revisions outperforms LLM
self-selection (RQ2b, planned). Figure placeholder: transfer/retention matrix.]**

### 4.6 Pilot Evidence (Internal, Unreleased)

> Pilots ran on the oracle-free configuration (engine-only evidence; leakage-asserted) but
> under evolving instrumentation: several earlier rounds predate audit fixes and
> counting-口径 changes (chooseActive fallback counting, patch-overwrite gates, digest
> content), data versions drifted, and the earliest matrix rounds predate the engine-only
> arm (their rule-level error rates came from score-based attribution and are **not**
> cited here — win rates, coverage, fallback, and declare-end shares are engine-computed
> throughout and are the only numbers used). Treat every number as directional evidence
> only; none is a confirmatory result.

| Result | Where it matters |
|--------|------------------|
| Engine-speed execution: a batch of 10 plan-vs-plan games ≈ 11 s at 4-way concurrency; the superseded live-LLM design cost ≈ 2,258 s per game | §3.1 — sample sizes |
| Round-0 one-shot authoring: plans of ~14–60 rules (typical healthy 30–44); validation passed after 0–6 bounded repair attempts | RQ1 authoring quality |
| 8-deck, 36-cell round-robin matrices (engine WR): backbone A's win-rate ordering (84.3% → 0.0% across decks) is nearly inverted under backbone B (75.7% → 4.3%) | RQ1 discrimination — the matrix measures the model's planning, not deck strength |
| Cross-model pairing order (A > B > C > D) unchanged after a full revision generation; 8/12 per-pair scores identical (engine WR) | RQ2/RQ4 stability of relative strength |
| Coverage ≠ competitiveness: a deck with 94.2% coverage and 0.5% fallback won 0 games (all draws — a turtling plan); the same deck won 67.1% under another backbone's plan | §3.5 — coverage and rule quality must be reported separately |
| Both-sides-conservative revision produced an all-draw 10-game generation (declare-end share 46/22% → 68/45%) — the "turtling" deadlock that motivates the declare-end share monitor and reflection discipline | §3.4 Tier 3 / §3.6 |
| Dead-rule probes drive real fixes: `thenMiss` + per-rule-hit heatmaps located two genuine bugs in as many pilot rounds (a never-satisfiable cost condition and an `+omni` typo), each fixed by one targeted rule revision | RQ2/RQ4 rule-quality signal |
| Source-world confabulation is caught at validation, not at play: authoring drafts routinely reference characters/cards outside the deck or with hallucinated ids (e.g., 27 dead rules intercepted in one reflection round; an element-name typo producing 23 validation errors; repeated out-of-deck character references requiring repair re-rolls) — and these vanish once full card text plus closed-vocabulary checks are in the loop | §2.1 contamination claim; RQ1 authoring quality |
| S-series self-evolution pilots (engine-only evidence, single matchup): win rate saturates by generation 3 (~60% locked across 6 further generations); single-rule ablation verdicts all inconclusive from generation 7 (effects below the N ≥ 20 noise floor) → main ladder stopped at 9 generations | RQ2 + §3.3 stop rule; saturation = change measurement |
| Evidence-source contrast in the S-series: the mirror-evidence-only sub-arm regressed on a held-out opponent for three consecutive generations, while the cross-opponent-evidence main arm did not — direct pilot evidence that narrow evidence overfits its opponent | RQ4(a) evidence breadth |
| Prompt-discipline effects: adding the rule sheet + full card data made dice conditions and kill filters routine; declare-end discipline + full-digest reflection moved coverage 70.6% → 96.8% and fallback 29.2% → 3.3% in one pilot cycle | RQ3 — scaffold effects are measurable |
| Anchor two-stage authoring (1,280-game, 8-deck × 2-model tournament, engine WR): coverage/fallback were balanced across arms (≈92%/≈7%), yet WR showed a large model × arm interaction — one model 53.8% anchor vs. 35.8% control; the other reversed | RQ3 — scaffold effects are model-dependent |
| Authoring robustness across backbones: repair-free first-pass authoring ranged from ~50% to 100% by model; one flash-tier model repeatedly burned its reasoning budget on `--mirror` drafts (no complete plan within token caps) | RQ1 authoring quality |

**[TBD: figure placeholders for §4.2–4.5 analyses once confirmatory runs complete.]**

---

## 5 Related Work

**Game benchmarks for agents.** Classic RL environments (ALE, MiniGrid, Procgen), text and
embodied worlds (TextWorld, ALFWorld, MineDojo, Voyager), and recent LLM-game benchmarks
(lmgame-Bench, Orak, PokeAgent Challenge) evaluate increasingly rich agent capabilities but
rarely combine imperfect information, long-horizon strategy, and longitudinal
self-evolution in one environment. Closest to ours are the TCG efforts: TCG-Bench targets
TCG reasoning tasks, and PTCG-Bench (Hua et al., 2026) evaluates LLM agents on Pokémon TCG
with a longitudinal protocol and harness ablations. GITCG-Bench differs in three ways:
(i) the environment — GITCG's per-round dice make resource allocation the central decision,
and its 3-character/30-card format yields strong, non-transitive deck identities;
(ii) methodology — control-arm attribution for self-evolution claims, label-free oracles
anchored in a rules-as-code engine, and no LLM-as-judge; (iii) reporting — cell-based
statistics with matchup matrices instead of a scalar rating, avoiding aggregation artifacts
in a non-transitive metagame.

**Self-evolving agents.** Reflection and experience reuse (Reflexion, ExpeL, Generative
Agents, MemGPT-style long-term memory), prompt and program evolution (PromptAgent, GEPA,
EvoSkill), the evolution-of-heuristics lineage (EoH, MeEvo, CoupleEvo, A-CEoH, RAISE), and
verifier-gated self-improvement (Salas 2026, verifier-selected self-training) provide the
mechanism families that GITCG-Bench instantiates in executable form: self-evolution is the
revision of a machine-validated decision tree, every revision claim is falsifiable by
counterfactual single-rule ablation judged on engine-side criteria, and — where a
mechanical selector is enabled — revisions enter the trunk through a gate that consumes
only engine facts and paired outcome statistics. PTCG-Bench recently reported that five
such mechanisms fail to improve monotonically on Pokémon TCG; GITCG-Bench is designed to
make the corresponding claims falsifiable per mechanism through its control-arm mapping,
rather than comparing mechanisms only against a non-evolving baseline.

**Card-game AI.** Search- and learning-based players (ISMCTS variants, RL agents in the
line of DouZero/Suphx/AlphaHoldem, this engine's own MCTS/fixed-policy players) serve as
frozen anchors and victims, not as ground truth — a deliberate limitation, since fixed
policies have known biases (e.g. skewed mirror win rates on specific decks). Score-based
baselines and attribution models, while available to the community, are deliberately kept
out of the experiments reported here: the benchmark's oracle-free configuration measures
LLM-authored policies with engine-side facts only (§3.4), so comparisons stay free of any
particular external model's preferences.

**Agent harnesses.** SWE-agent showed that agent–computer interface design materially
changes measured model capability; PTCG-Bench quantified harness effects in TCG play.
GITCG-Bench extends this line by making the *authoring* interface the measured object —
which information is injected (rules sheet, card data, anchors), which reasoning and
module surfaces are available (thinking channel, agentic evidence modules), and how outputs
are validated and repaired — while the in-match tool surface is deliberately reduced to a
deterministic executor whose own choices (fallback policy, coverage gates, portfolio
routing) remain independently ablatable.

---

## 6 Conclusion

> **[TBD — rewrite once confirmatory experiments exist. Draft below assumes no results
> yet.]**

We presented GITCG-Bench, a label-free benchmark for evaluating LLM agents' decision-making
and attributable self-improvement in Genius Invokation TCG, in which the LLM is measured as
an offline strategy author: its in-match policy is a machine-validated decision tree,
executed deterministically and audited per decision point. The design contributes three
methodological commitments to game-agent evaluation: executable, falsifiable policies
instead of opaque live interactions; control-arm attribution for any self-evolution claim;
and annotation-free, engine-side measurement anchored in a rules-as-code engine and
trace-level accounting — with no score-based oracle in the loop or in the reported numbers.
The benchmark environment, protocol, and audit instrumentation are implemented (authoring,
validation, batch execution, reflection, engine-only evidence with leakage assertion,
ablation, portfolios, version pinning); confirmatory experiments are planned per §4.
**[TBD: 1–2 sentences of findings + limitations + release statement.]**

---

## References

> **[TBD — convert to BibTeX at submission time; ordering and completeness provisional.]**

- Agrawal et al., 2025. GEPA: Reflective prompt evolution can outperform reinforcement learning.
- Alrashed et al., 2026. TCG-Bench. arXiv.
- Alzubi et al., 2026. EvoSkill: Self-evolving skill libraries for LLM agents. arXiv.
- Bellemare et al., 2013. The Arcade Learning Environment (ALE). JAIR.
- Bömer, T., Koltermann, N., Disselmeyer, M., Amberg, B., Meyer, A., 2026. Algorithmic
  Prompt-Augmentation for Efficient LLM-Based Heuristic Design (A-CEoH). arXiv:2601.19622.
- Chevalier-Boisvert et al., 2023. MiniGrid & MiniWorld. NeurIPS Datasets and Benchmarks.
- Côté et al., 2018. TextWorld: A learning environment for text-based games. arXiv:1806.11532.
- Fan et al., 2022. MineDojo: Building open-ended embodied agents with internet-scale knowledge. NeurIPS.
- Glickman, M., 2012. The Glicko-2 rating system.
- HoYoverse, 2022–2026. Genshin Impact — Genius Invokation TCG (game and official rules).
- Hua, D., Sun, Y., Huang, R., Gao, F., Wang, C., Yang, Y., 2026. PTCG-Bench: Can LLM Agents
  Master Pokémon Trading Card Game? arXiv:2605.29653.
- Hu et al., 2025. lmgame-Bench: How good are LLMs at playing games? arXiv.
- Karten et al., 2026. The PokeAgent Challenge. arXiv.
- Liu et al., 2024. Evolution of Heuristics (EoH): Towards automatic heuristic design using
  large language models. ICML.
- Mnih et al., 2015. Human-level control through deep reinforcement learning. Nature.
- Mohanty et al., 2021. Measuring sample efficiency and generalization in RL benchmarks (Procgen). NeurIPS D&B.
- Ou et al., 2025. [Self-improvement survey — as cited in PTCG-Bench]. **[TBD: full cite]**
- Packer et al., 2023. MemGPT: Towards LLMs as operating systems. arXiv:2310.08560.
- Park et al., 2023. Generative Agents: Interactive simulacra of human behavior. UIST.
- Park et al., 2025. Orak: A foundational benchmark for training and evaluating LLM agents. arXiv.
- Salas, R., 2026. Governance Records as Supervision: Verifier-Selected Self-Training for
  Structured Workflow Repair. arXiv:2608.18324.
- Shinn et al., 2023. Reflexion: Language agents with verbal reinforcement learning. NeurIPS.
- Shridhar et al., 2020. ALFWorld: Aligning text and embodied environments for interactive learning. ICLR.
- Silver et al., 2017. Mastering the game of Go without human knowledge. Nature.
- Tan et al., 2025. In prospect and retrospect: Reflective memory management for long-term
  personalized dialogue agents. ACL.
- Team et al., 2022. Human-level play in the game of Diplomacy (Cicero). Science.
- Vinyals et al., 2019. Grandmaster level in StarCraft II using multi-agent reinforcement learning. Nature.
- Wang, G. et al., 2023. Voyager: An open-ended embodied agent with large language models. arXiv:2305.16291.
- Wang, X. et al., 2024. PromptAgent: Strategic planning with language models enables
  expert-level prompt optimization. ICLR.
- **[TBD: full cites for DouZero, Suphx, AlphaHoldem, ISMCTS, and the Agent Skills spec
  (Anthropic, 2026), cited in §5.]**
- Xu et al., 2026. A-MEM: Agentic memory for LLM agents. NeurIPS.
- Yang, J. et al., 2024. SWE-agent: Agent-computer interfaces enable automated software
  engineering. NeurIPS.
- Zhao, A. et al., 2024. ExpeL: LLM agents are experiential learners. AAAI.
- [MeEvo] 2026. MeEvo: Metacognitive Evolution Combined with Natural Evolution for Automatic
  Heuristic Design. arXiv:2606.14202.
- [CoupleEvo] 2026. CoupleEvo: Evolving heuristics for coupled optimization problems using
  large language models. arXiv:2605.06341.
- [RAISE] 2026. RAISE: LLM-based automated heuristic design with robust adversary instance
  search. arXiv:2606.31801.
- [DGS] 2026. How to guide LLM generation: Dual-surrogate guided search for automated
  heuristic design. arXiv:2607.13911.
- The Genius Invokation TCG engine and data: `@gi-tcg/core`, `@gi-tcg/data` (AGPLv3).
  **[TBD: public repo URL + citation format.]**

---

# Appendix A Complete Rules of Genius Invokation TCG

This appendix summarizes the official rules of Genius Invokation TCG as implemented in the
GITCG-Bench engine (`@gi-tcg/core` + `@gi-tcg/data`, data version 6.5). Where the engine
makes an implementation choice, it is marked **[engine]**. For the authoritative wording of
card-specific effects and timing details, we refer readers to the official in-game rulebook
(HoYoverse). Figure 1 (main text) shows an annotated card and board.

## A.1 Setup

- **Lineup.** Each player fields exactly **3 character cards** and a deck of exactly **30
  action cards**. A deck may contain at most **2 copies** of any same-name action card, and
  at most **1 Arcane Legend** card; the Arcane Legend card (if any) is automatically added
  to its owner's opening hand.
- **Elemental resonance.** If at least 2 of a player's 3 characters share an element, the
  deck may include that element's *Elemental Resonance* cards.
- **Opening.** Each player shuffles their deck, draws **5 cards**, may mulligan once
  (shuffle any number back and redraw the same number), then chooses one **initial active
  character**; the other two characters are *on standby*. The first player is decided before
  the first Roll Phase (in GITCG-Bench, deck slots alternate so that turn order is balanced
  across a cell; §3.3).

## A.2 Characters, Skills, and Energy

Each character card defines: **HP** (typically 10; some characters have 11–12), one
**element** (Pyro, Hydro, Anemo, Electro, Dendro, Cryo, Geo), a **weapon type** (sword,
claymore, polearm, bow, catalyst, or *other weapons*), a **faction**, and a skill suite:

| Skill | Typical cost | Effect profile |
|-------|--------------|----------------|
| Normal Attack | 1 die of own element + 2 dice of any type | Modest damage (usually Physical); +1 Energy |
| Elemental Skill | 3 dice of own element | Card-specific elemental effect; usually +1 Energy |
| Elemental Burst | 3–4 dice of own element + full Energy | Strong effect; consumes all Energy |
| Passive / Talent | — | Persistent card-specific rules |

Energy is capped per character (2 or 3, as printed) and is gained mainly through Normal
Attacks and Elemental Skills. Only the **active character** can use skills and is the
default target of incoming attacks; damage, auras, equipment, and statuses attach to
individual characters, and defeated characters stay defeated — losing a character is
permanent board attrition.

## A.3 Elements, Auras, and Elemental Reactions

Damage has a **type**: one of the seven elements, **Physical**, or **Piercing** (which
ignores shields). When a character takes **elemental damage of an applicable element**
(Pyro, Hydro, Electro, Dendro, Cryo), that element is applied to it as an **aura**; Anemo
and Geo damage never apply auras, and Physical/Piercing damage applies none. Applying a new
element to an existing aura triggers an **elemental reaction**, consuming the aura:

| Reaction | Trigger (aura × incoming) | Effect |
|----------|---------------------------|--------|
| Vaporize | Hydro × Pyro | DMG +2 |
| Melt | Cryo × Pyro | DMG +2 |
| Overloaded | Electro × Pyro | DMG +2; the target is forcibly switched to the next character |
| Superconduct | Cryo × Electro | DMG +1; 1 Piercing DMG to all opposing standby characters |
| Electro-Charged | Hydro × Electro | DMG +1; 1 Piercing DMG to all opposing standby characters |
| Frozen | Cryo × Hydro | DMG +1; target is *Frozen* — cannot use skills this round; a Frozen character taking Physical or Pyro DMG takes +2 and thaws |
| Swirl | (any applicable aura) × Anemo | 1 DMG of the swirled element to all opposing standby characters (applies that element to them) |
| Crystallize | (any applicable aura) × Geo | DMG +1; your active character gains 1 Shield point (max 2 stacks) |
| Burning | Dendro × Pyro | DMG +1; creates *Burning Flame* on the opposing side — End Phase: 1 Pyro DMG (stacks to 2 usages) |
| Bloom | Dendro × Hydro | DMG +1; creates *Dendro Core* — your next Pyro or Electro DMG +2 |
| Quicken | Dendro × Electro | DMG +1; creates *Catalyzing Field* — your next 2 instances of Dendro or Electro DMG +1 |

Additional rules: Cryo and Dendro can **coexist** on one character; a reaction against such
a target consumes the Cryo aura first and leaves Dendro applied. Version 6.x introduced
**Lunar** reaction variants (Lunar-Charged, Lunar Bloom, Lunar-Crystallize): when enabled by
specific characters, the corresponding base reaction is upgraded to its Lunar variant with
enhanced effects. The engine implements the complete table above, including coexistence and
Lunar remapping, as code (`core/src/base/reaction.ts`) — this table is itself oracle O1
(§3.4), so reaction arithmetic in agent rationales is machine-checkable.

## A.4 Round Structure

A match proceeds in rounds (typically 4–8; **[engine]** hard-capped at 15, after which the
game ends and is recorded as a draw if no player has won).

1. **Roll Phase.** Each player rolls **8 elemental dice** — 8-sided, one face per element
   plus the wild **Omni** face — then may **reroll** any chosen subset once (certain effects
   grant extra rerolls). Dice are a per-round resource: they do not persist into the next
   round (maximum 16 under effects that add dice **[engine config]**).
2. **Action Phase.** Starting with the first player, both sides alternate taking **one
   action at a time** until both have declared the end of the round:
   - **Use a skill** of the active character (pays its dice/Energy cost) — a *combat action*
     that ends your turn;
   - **Play an action card** from hand (pays its dice cost) — a *fast action* that does not
     end your turn;
   - **Switch character**: pay 1 die of any type to bring a standby character active — a
     combat action (certain cards make switching a fast action);
   - **Elemental tuning**: discard 1 hand card to convert 1 of your dice into the active
     character's element — a fast action;
   - **Declare the end of the round**: you take no further actions this round; the player
     who declares first **acts first in the next round**.
   When your active character is defeated, you immediately choose a standby character to
   become active (free). If all 3 of a player's characters are defeated, that player loses
   immediately.
3. **End Phase.** End-phase effects resolve in order — summons attack, support and status
   effects tick, round-limited effects expire — then each player **draws 2 cards**. Hand
   size is capped at 10.

## A.5 Action Cards and Zones

The 30-card deck is built from three categories:

- **Equipment cards** — *Weapons* (matching weapon type), *Artifacts*, character-specific
  *Talent* and *Technique* cards — attach to a character and persist.
- **Event cards** — one-shot effects, including *Food* (a character can eat at most once per
  round) and *Elemental Resonance* cards (§A.1).
- **Support cards** — *Companions*, *Locations*, and *Items* — occupy a shared **support
  zone** (max 4 per side) and trigger over multiple rounds.

Skills and cards can further create **Summons** (a separate zone, max 4 per side), which act
during the End Phase; **Combat Statuses** (team-wide effects) and **Character Statuses**
(including shields and the reaction-generated effects of §A.3) round out the board state.
All zones are public except each player's hand and deck order; **[engine]** the engine's
`exposeState` enforces exactly this visibility boundary, which is what makes the POMDP
formalization of §2.2 literal rather than approximate.

## A.6 Terminology Map

| Term in this paper | Meaning |
|--------------------|---------|
| Active character / on standby | The one character that can act / the other two |
| Elemental dice / Omni | Per-round action resource / wild face matching any element |
| Elemental tuning | Discard 1 card to convert 1 die to the active character's element |
| Combat action / fast action | Action that ends / does not end your turn |
| Declare the end of the round | Pass for the rest of the round; first declarer acts first next round |
| Aura | Element applied to a character by elemental damage (never Anemo/Geo) |
| Piercing DMG | Damage that ignores shields |
| Arcane Legend | A restricted card rarity: ≤1 per deck, guaranteed in the opening hand |

---

# Appendix B Deck Pool

> **[TBD — final pool lists. The pool is drawn from the companion gold-match dataset of
> tournament-grade deck lists; pilot runs use the eight decks nicknamed internally
> hongniu / leihe / leilang / moyou / shenxiao / shuiba / shuining / shuizhai, spanning
> burst-combo, summon-ramp, attrition/control, and midrange archetypes. For each deck this
> appendix will report: full list (3 characters + 30 action cards), archetype, resource
> focus, and the agent-facing challenge — modeled on PTCG-Bench Table 3.]**

| Deck | Archetype | Key mechanics | Agent challenge |
|------|-----------|---------------|-----------------|
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |
| [TBD] | | | |

---

# Appendix C Authoring Interface and Executable Policy Details

## C.1 The plan artifact (`GamePlanV1`)

All LLM interaction happens offline — authoring before a match batch, reflection between
batches. The only object that crosses the boundary into match execution is the validated
plan artifact:

```typescript
interface GamePlanV1 {
  version: "GamePlanV1"
  planId: string                       // content hash (sha256, first 12 hex)
  parentPlanId: string | null          // revision lineage
  createdAt: string
  author: string                       // model id; "manual" for hand-written plans
  sampling?: { temperature: number; seed?: number; anchor?: boolean }
  context: {
    deckCode: string
    opponent: { kind: "mirror" } | { kind: "known_deck"; deckCode: string }
            | { kind: "unknown_deck" }
    gameVersion?: string
  }
  predictions: { winRateEstimate: number; expectedRounds: number
                 confidence: number; keyThreats: string[] }   // mandatory (calibration)
  opening: { chooseActive: OpeningChooseActiveRuleV1[]
             mulligan: MulliganRuleV1[]
             reroll: RerollRuleV1[] }
  phases: GamePlanPhaseV1[]            // active phase's rules prepend to the global chain
  rules: DecisionRuleV1[]              // global main policy
  fallback: { policy: "baseline" | "conservative" | "declare_end" }   // mandatory
}
```

Each `DecisionRuleV1` is `{ priority, when?, then, reason }`; the `reason` string enters
the trace and reflection attribution. `when` conditions are `{field, op, value}` triples
with `op ∈ {<=, >=, ==, !=, <, >}`; `value` may be a literal or a `$field` dynamic
reference to another whitelisted field.

## C.2 The `when` field vocabulary (player-view, closed)

Rules are evaluated against the player-view state the executor receives — never god-view —
which is exactly what makes hidden-information violations unrepresentable:

| Category | Example fields |
|----------|----------------|
| Process | `round`, `turn`, `actionsTakenThisTurn`, `phase` |
| Own characters | `self.active.{hp, energy, maxEnergy, aura, defId, element, alive}`, `self.characters.<defId>.{hp, energy, alive}`, `self.aliveCount` |
| Opponent characters | `opponent.active.{…}`, `opponent.characters.<defId>.{…}`, `opponent.aliveCount` — **no hand fields exist** |
| Resources | `dice.total`, `dice.omni`, `dice.<element>`, `hand.count`, `hand.hasCard.<defId>`, `hand.countWithTag.<tag>` |
| Board | `self.summons.count`, `opponent.summons.count`, `self.supports.count`, `opponent.supports.count` |
| Derived threats | `opponent.threat.{maxDamage, lethal, lethalP, burstReady, burstP, maxDamageAfterSwitch}` (upper-bound / probability estimates) |

Unknown fields are rejected at validation time — never silently false at run time, since
one-shot mode has no online LLM to correct a mistyped rule.

## C.3 Action specification and execution mapping

`then` is an action specification matched against the engine's legal candidates (each
carrying engine-computed previews: required costs, auto-selected dice, validity, damage,
`causeDefeated`, reactions):

- `action_case ∈ {useSkill, playCard, switchActive, elementalTuning, declareEnd}` maps to
  the engine action type;
- `useSkill` optionally filters by `skill_type ∈ {normal_attack, elemental_skill, burst}`;
  `playCard` by `card_def_id` or `card_tag`; targets are `opponent.active` /
  `opponent.benched` or a character definition id (resolved to the runtime entity);
- preview filters (`kills`, `damage_min`, `prefer_reaction`) constrain candidates by
  engine-computed preview data;
- among matching candidates the executor picks deterministically (highest preview damage,
  then lowest index).
Opening methods have their own rule shapes: `chooseActive` chains on `characterDefId`;
mulligan rules `keep`/`toss` by defId or tag; reroll rules keep listed elements with an
optional `minKeep`. The executor implements the player interface over five methods
(`action`, `chooseActive`, `switchHands`, `rerollDice`, `selectCard`); `selectCard` is a
rare path resolved to the first candidate.

## C.4 Validation, repair, and lint

1. **Structural** — schema, enums, required fields, `predictions` numeric ranges,
   priorities unique per chain;
2. **Closed vocabulary** — `when` fields ⊆ C.2 whitelist; operators and action cases in
   their enums; `phaseId` references closed;
3. **Semantic** — character/card definition ids exist in the pinned data version and belong
   to the deck's roster; references to cards outside the deck are dead rules and are
   reported (mechanically removable); the empty plan (0 rules) is a hard error.
Auto-repair normalizes known mechanical defects (string→numeric ids, single-object→array,
target normalization) and counts them. Lint flags shadowed rules (a rule whose conditions
are implied by an earlier one), fully duplicated conditions, and self-contradictory
(never-true) rules. Repairable vs. fatal issues are graded so the bounded repair loop
(≤3 attempts per authoring call) knows what to fix; all issue counts are authoring-quality
signals (§3.5).

## C.5 Authoring and reflection harness

Authoring inputs: the fixed game-rules sheet; per-card text and costs of both deck lists
(extracted from `@gi-tcg/data`); the schema spec; fixed few-shot examples; opponent
context. Ablatable switches: `--anchor` (two-stage: a StrategyAnchor sidecar is produced
first — archetype judgment, kill math, combo lines, risk triggers — and conditions the
plan); `--turns N` (agentic loop with on-demand evidence modules and draft–validate cycles
vs. the one-shot contrast arm); `--no-thinking` (reasoning channel off; on by default for
reasoning models); `--game-version` pinning (card text rendered from the pinned version).
Every call's output is validated with bounded repair; failures are recorded per plan, not
silently patched. Loop transcripts and harness statistics (drafts, patches merged, gated
finals, protocol errors, reasoning-only turns salvaged vs. failed, token and wall-clock
totals) are saved as sidecar artifacts (Appendix E). Reflection uses the same harness
surface plus the evidence package of §3.6/Appendix D.

## C.6 Engine-side evidence discipline (oracle-free configuration)

All experiments in this paper run with engine-only evidence. Concretely:

- **In-loop criteria are engine facts.** Reflection evidence is restricted to the items of
  §3.4 (O1/O1b/O2/O3/O5): validation and lint reports, trace counts (coverage, fallback,
  per-rule hits, `thenMiss`, zero-hit rules, declare-end share), fallback clusters,
  engine-derived threat readings (`opponent.threat.*`, upper-bound/probability semantics),
  per-decision digests, static-replay reports, and paired outcome statistics. LLM
  narrative never enters any in-loop criterion.
- **Leakage assertion.** Before an evidence run, the harness scans the run directory
  (including `game-*` subdirectories) for any oracle back-computation artifact
  (`plan_eval*.json` / `plan_eval_summary*.json`) and fails fast if one exists; the exact
  prompt is archived (`<out>.prompt.txt`) so the absence of oracle-derived content is
  machine-checkable.
- **Ablation judging is engine-side.** `plan:ablate` in this configuration never reads
  evaluation artifacts; the judging functions (`judgeEngineOnly`) apply a confusion gate
  (arm coverage drop or fallback-rate rise beyond a tolerance, default 5 pp ⇒
  inconclusive), a `thenMiss`-zeroing criterion for revise verdicts, and a within-cell WR
  interval (N ≥ 20, minimum effect ±3 pp) otherwise.

**Out of scope.** Score-based attribution — an external closed-source self-play-trained NN
checkpoint (the "clean_genius_AI" model of its authors, queried black-box, locked to game
data version 6.3.0) or a legacy determinized-search (ISMCTS) oracle — exists in the
codebase (`plan:eval`) but is **not used in any experiment reported here**; evidence runs
assert its absence, and reported numbers never derive from it. Re-enabling score-based
attribution would require re-deriving the audit and saturation claims of §3.4/§3.6 under
the discipline documented in the v0.2 draft (kept in git history).

## C.7 Superseded interactive interface

The v0.1 design — per-decision live LLM tool calls over an RPC session (`choose_action`,
`get_turn_digest_v1`, `strategy_store`, …), ≈38 minutes per game, with unverifiable
free-text memory updates — is superseded by the offline authoring design and is not part
of the benchmark protocol. It is documented for history in the v0.1 design files
(`packages/benchmark/battle-benchmark/DESIGN.md` v0.9 and `SELF-EVOLUTION-IMPL.md` v0.2).

---

# Appendix D Decision-Tree Revision Mechanism Details

**Engine-side evidence package (per generation, per opponent group).** Engine-side
aggregates computed from trace summaries — win rate, average rounds, coverage, fallback
rate, per-rule hits and `thenMiss` counts, declare-end share, zero-hit rule alerts — are
injected as authoritative statistics (the LLM does not recompute counts from raw logs).
Fallback decision points (with state digests) are capped per game (3) and per run (8);
lethal-threat decision points (engine-derived `opponent.threat.lethal === true` or
`lethalP ≥ 0.5`) likewise; the full per-decision-point digest (one line per action decision
point: digest | hit rule | chosen action | threat | fallback | `thenMiss`) is subject to a
line budget (default 420) in which anomaly rows are never dropped and only agreeing rows
are subsampled. Fallback gaps are clustered by (active character × round); clusters with
≥5 occurrences or ≥20% share mark concentrated coverage gaps. The digest renders dice color
composition, standby energy, opponent hand count, and the entity lists of
summons/supports/combat statuses — but never either hand's card contents (unobservable).
In the engine-only configuration there is no oracle column anywhere in the evidence; the
threat readings are the only quantitative defensive anchor.

**Reflection output.** `ReflectPlanResultV1`: `{ basePlanId, predictionPostmortem,
ruleVerdicts: [{ ruleRef, verdict: keep|revise|remove, justification,
falsifiableClaim|null }], revisedPlan: GamePlanV1, revisedPredictions }`. Disciplines:
`ruleRef` must exist in the base plan (closed set); the revised plan must pass full
validation; predictions are force-refilled; no directional claim below N = 10 (stated in
the prompt and checked by output annotation). Each non-empty `falsifiableClaim`
automatically defines an ablation arm: the base plan modified in exactly that rule, rerun
on the same seed ladder. Ablation judging (engine-only, pure functions) applies a
confusion gate first — arm coverage drop or fallback-rate rise beyond tolerance (default
5 pp) ⇒ `inconclusive` — then the claim-specific criterion: `thenMiss`-zeroing verdicts
are judged by whether `thenMiss` reached zero (supported) or not (inconclusive/refuted);
remaining verdicts by the within-cell WR interval (requires N ≥ 20 and effect beyond
±3 pp for a directional call). Arm plans are archived with the report for audit.

**Patch protocol.** Ops (add/remove/edit a rule, retune a condition) are merged
server-side into the current tree; a merge is all-or-nothing and rejected wholesale on
any violation (unknown ruleRef, duplicate command, unknown op/key, over `maxOps`, missing
layer prefix). Every merge is re-verified by a static replay over historical trace
decision points: a hit-matrix diff (fallback rate base→next, changed rules, hit
migrations) plus per-op counterfactual assertions — `no-target` (rule had no associated
`thenMiss`/zero-hit points), `ineffective` (target points still hit by the same rule),
`fixed` (target points left the rule without entering fallback), `partial` (otherwise,
with coverage-hole notes). Two known limitations are documented at the口径 level: static
replay evaluates `when` only (`then` matching needs a live engine), so hit matrices are
coverage *upper bounds*, and `then`-mapping (`thenMiss`-type) revisions read as
ineffective/no-target in assertions — they require batch re-validation or ablation arms.
Replay reports are advisory (the final gate only requires the plan id to change);
whole-draft overwrites while patches are pending require an explicit
`overwritePatches: true` confirmation.

**Engine-only evidence arm (default protocol).** Reflection runs with `--evidence
engine-only`: a startup assertion scans the run directory and refuses to start if any
`plan_eval*.json` exists (explicit hygiene, not implicit), evidence extraction and module
reads are gated to engine-side content, the oracle-free prompt variant is used, and the
exact prompt is archived (`<out>.prompt.txt`) for a leak machine-check. This is the
default for all runs reported in this paper, not an optional arm.

**Two-layer portfolio.** `PlanPortfolioV1` manifests group a General tree with Single
trees keyed by opponent deck code; batch runs route k = 2 (matching Single tree, else
General). Rule keys carry layer prefixes (`general:…`, `single:<label>:…`), so trace
keys, reflection ruleRefs, and ablation rankKeys stay consistent. Portfolio reflection
(D6) suggests revising the General tree when evidence for a rule spans ≥2 opponent groups
and the matching Single tree when it concentrates in one.

**Mechanical selection (planned).** The current reflection stage is single-candidate
(generate-1 → verify-1; the LLM self-selects its one revision). The planned
verifier-selected loop emits K candidate revisions (K = 2–4), verifies each with
engine-only judging plus same-seed paired outcome statistics, and lets a mechanical rule
select the trunk revision; LLM narrative is never an in-loop criterion. Candidates,
verdicts, and the selected trunk would be archived per generation. A paired (McNemar-style)
exact test on the same seed ladder and a harvest/holdout opponent split are planned
companions (harvest opponents feed revision; holdout opponents only measure), so that
revision evidence and evaluation never share the same opponents.

**Saturation and stop discipline.** A main ladder stops at the generation where win rate
has plateaued across ≥3 generations and single-rule ablation verdicts are all inconclusive
(effects below the N ≥ 20 noise floor); pilot practice stopped at 9 generations. Saturation
is read as a signal to change measurement (larger N, a different arm, a different
difficulty layer), not as evidence that the plan is exhausted. Validation/lint/repair
counts and harness statistics (drafts, patches merged, gated finals, reasoning-only turns
salvaged vs. failed, tokens, wall time) are logged per generation as authoring-quality and
behavioral signals.

**Default configuration** (all values in `config.json`): `evidence = engine-only`
(sole mode in this paper); `fallback = conservative` (measured arms; `declare_end` as an
arm variant; `baseline` contrast-only); `rounds/generations = K ≤ 9`;
`digestLineBudget = 420`; `maxOps = 8`; `coverageTol = 5pp`; `minEffect = 3pp`;
`winRateNMin = 20`; data version pinned per run; reflection and authoring share the same
backbone; key generation claims use N ≥ 20 same-seed paired ladders.

---

# Appendix E Artifacts and Run Layout

Each generation of a matchup produces one **run directory** (append-only). All artifacts
are emitted alongside the pinned `config.json` (deck fingerprints, opponent policy id,
seed ladder, evidence arm, fallback policy, data version, K, per-arm switches):

| File | Writer | Content |
|------|--------|---------|
| `plan.side0.json` / `plan.side1.json` (or `portfolio.side0.json`) | batch runner | the authored plan(s) that played each side |
| `game-NNNN/plan_trace.json` (`.side1.json`) | executor | per-decision-point trace + per-game summary |
| `game-NNNN/game_state_log.json` | engine | full state log (seed, states, mutation chain) for counterfactual reconstruction and static-replay alignment |
| `summary.json` / `summary.side1.json` | batch runner | run-level aggregates |
| (none — asserted absent) | plan:eval (retained in code) | score-based back-computation is **outside** the oracle-free configuration; evidence runs assert no `plan_eval*.json` exists |
| `<out>.harness.json` / `<out>.transcript.jsonl` / `<out>.prompt.txt` | author / reflect | harness statistics; per-turn records with full validation feedback; exact prompt (leakage machine-check) |
| `ablation-report.json` + arm plans | plan:ablate | counterfactual rule-ablation verdicts |
| `portfolio.json` / `reflect.*` | reflect (portfolio mode) | portfolio manifest updates and sidecars |

**Per-decision-point trace entry (`PlanTraceEntry`):**
`{ seq, round, turn, method: "action" | "chooseActive" | "switchHands" | "rerollDice" |
"selectCard", stateSignature, phaseId, candidateCount,
matchedRule { scope, priority, reason, layer? }, fallbackUsed, fallbackPolicy?, chosen,
threat?, notes[], thenMiss?[] }` — `thenMiss` lists rule keys whose conditions held but
whose action matched no legal candidate (dead-rule probe). The state signature links each entry to the engine state log for static-replay and counterfactual alignment.

**Per-game trace summary:** `{ result, rounds, decisionCounts { total, ruleMatched,
fallback }, coverage = ruleMatched / total, perRuleHits, perRuleThenMiss }` (all methods
counted).

**Run-level aggregates (`summary.json`):** `winRate = wins / games` (draws in the
denominator, not the numerator), `avgRounds`, `avgCoverage`, `fallbackRate =
Σfallback / Σtotal` (all-method口径; reflection-side counts are action-only — align口径
before comparing files), `perRuleHits` / `perRuleThenMiss` (accumulated over games;
portfolio keys carry layer prefixes), `perGame[]` (gameDir / seed / winner / rounds /
coverage / matched / fallback / total).

**Out-of-scope artifacts:** score-based back-computation (`plan:eval`, producing
`blunderRate`, rule-level attribution, and per-decision value deltas against an external NN
or search-based oracle) exists in code but is not produced in the oracle-free configuration;
evidence runs assert the absence of any `plan_eval*.json` before reflection starts.

**Reflection artifacts:** per-rule verdicts `{ ruleRef, verdict, justification,
falsifiableClaim }` with closed-set ruleRefs; the revised plan (full draft or accumulated
patch ops); the prediction post-mortem; the evidence digest; and the static-replay report
of every patch merge. All records are append-only; evidence consumed by revision is
immutable by construction.

---

# Appendix F Prompt Templates

> **[TBD — the frozen prompt suite (author system, reflect system with its engine-only
> variant, anchor system, game-rules sheet, plan-schema spec, field-reference manual,
> harness-protocol prompts, fixed few-shot plans) lives in
> `packages/gi-agent/src/runtime/plan-oneshot/prompts/` and is part of the tested-side
> freeze (§3.3); it will be reproduced verbatim here once the Stage-1 configuration is
> frozen. The v0.1 interactive prompt templates were removed together with the superseded
> design.]**
