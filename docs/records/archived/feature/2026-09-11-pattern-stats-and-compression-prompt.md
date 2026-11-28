# Agent Note: 决策树冗余模式统计与压缩提示词设计

Status: archived —— 封印（原 implemented，按复核 G3 降级，正文冻结）；已落地；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：已实现（1–7、9–10 项，2026-09-11；第 8 项对照臂实跑待 LLM 凭据）** · 2026-09-11 · 语料实证基于 `packages/gi-agent/output/`（anchor-exp-v40 主实验 264 树 / whale-mama portfolios 36 树 / baseline 归档 42 树 / candidates-ab 12 树，按 planId 去重后 342 唯一树；分析脚本 `_analyze-*.mjs`，复现见附录 A）
> 主题：受测模型在 GamePlanV1 决策树里写下大量**形式相同、可压缩**的规则。本文给出 ① 各冗余模式的机械判据与实测频次，② plan-oneshot harness 内的频次统计子系统设计（离线扫描 CLI + lint + reflect 注入段 + 跨代趋势列），③ 追加给受测模型的"迭代时自主压缩"提示词文案（英文，挂载点明确）。

---

## 1. 实证参照值（output/ 实测）

### 1.1 模式总表

| # | 模式 | 机械判据 | 实测频次 | 可压缩性 |
|---|---|---|---|---|
| P1 | 跨 phase/跨池逐字规则复制 | 同一 `ruleKey`（规范化 when+then，priority/reason 不入 key）出现在 ≥2 个 scope（global / phase:\<id\>） | whale portfolios **11.8%**、baseline 12.1%、candidates-ab **17.0%**；anchor 主语料 1.2%（该语料 phases 均值仅 0.47 个/树，**不可用它统计本模式**） | **纯删不亏**（见 §4.1） |
| P1b | 同 then、when 互为真子集（phase 闸被吸进规则内 round 闸） | then 相同且 when 集合互为真子集（条件键 `field\|op\|JSON.stringify(value)`；双方 when 非空；**跨 scope** 限定——同 scope 对由 fields-lint ① 的链级条件包含检查覆盖，不重复报） | anchor 393 对（113/264 树）、whale 127、candidates-ab 40（实测口径**含同 scope 对**，故实现值应小于该数） | 合并为一条 + 规则内闸；**已实现 2026-09-11**（`PlanPatternStats.subsetPairs` + `"subset-pair"` issue + 注入段一行 + CLI 聚合） |
| P2 | "一角色/一卡一条"克隆家族 | `cloneKey`（skeleton 再挖空 `self.active.defId` / `hand.hasCard.<id>` 槽位）家族 ≥2 成员 | 覆盖规则 **37.5~40.3%（anchor）/ 44.1%（whale）/ 52.7~63.3%（candidates-ab）**；**100% 的树含至少一个家族**，最大单家族 45 成员 | 体量最大，但**不可自动合并**（§4.2），lint 报给模型决策 |
| P3 | id 自冗余 | (a) `when.self.active.defId == X` 且 `floor(then.skill_def_id/10) == X`；(b) playCard 规则 `when.hand.hasCard.X == true` 且 `then.card_def_id == X` | (a) whale 语料 **318/324 = 98.1%**（anchor 0/0，正向对照）；(b) 全语料 **8997/9045 = 99.5%** | **纯删零风险**（候选集已被引擎过滤，§4.3） |
| P4 | 低信息量 dice 闸 | (a) `dice.total >= 1` 为规则唯一 dice 闸；(b) 单规则 ≥2 个 dice 闸 | (a) **6638 条**；(b) **27.2%** 的规则（7863 条同时带 `dice.total` 与 `dice.<elem>+omni`） | 近零风险；lint 提示 |
| P5 | mulligan 空键样板 | 条目同时带 `keep`/`toss` 且其一为 `{}` | anchor 臂 50.4%、ctrl 臂 60.5~63.4%、qwen3.8-flash **100%** | **纯删零风险**（字节级） |
| P6 | reason 膨胀（跨代恶化） | 每规则 reason 字符数、reason 占树 JSON 字节比 | 占树体积 9.1~16.3%（anchor）/ **21.6~33.7%**（whale/baseline）；**r0→r3 每规则字符数 +73~83%**（32.3→59.1），规则数同期 -13% | 唯一持续恶化的维度；纯提示词治理 |
| P7 | 反思冻结（跨代继承） | 同 (model,arm,deck) 桶相邻代 distinct ruleKey 保留率 | **84~95%**；同 deck 跨代逐字复用 90.4% vs 跨 deck 同代仅 12.7%；mulligan 条数四代 0 变化 | 诊断指标（反映"无压缩激励"），不进单树 lint |

被否证的假设：fallback 无跨 phase 重复（schema 为单一全局标量，606 文件中 604 个 `conservative`）；跨模型不互抄（ruleKey Jaccard 0.020~0.108）——**重复的载体是"代"，不是 deck、不是模型**。

### 1.2 代表样例

**P1（whale，同 when+then 三份 phase 各一、reason 同义改写三份）**
`output/plan-oneshot/heuristic-baseline-20260910/deepseek-flash@r2__vs__heuristic/v4.0/2-vs-0/plan.side0.json`
```
ruleKey 5eef7729bb3b → early_game#p20 / mid_game#p47 / late_game#p66
when=[hand.hasCard.322008==true, self.supports.count<=3]
then={"action_case":"playCard","card_def_id":322008}
```

**P2（whale，17 成员的 playCard 克隆家族；全语料最大 45）**
`output/plan-oneshot/whale-mama-20260910/portfolios/ctrl/deepseek-flash/v4.0/1/plans/single.0.r0.json`
```
clone key: dice.total|>=|# & hand.hasCard.<id>|==|# ⇒ {"action_case":"playCard","card_def_id":"#"}
[p30] hand.hasCard.322006 + dice.total>=5 ⇒ playCard 322006
[p32] hand.hasCard.321008 + dice.total>=5 ⇒ playCard 321008
… 共 17 条，只差卡 id 与档位骰数
```

**P2b（anchor，"一角色一条"）** `output/anchor-exp-v40/iterate/plans/qwen3.8-flash/anchor.d1.r2.json`
```
[p1] when=[defId==1605, dice.geo+omni>=1, dice.total>=3, opp.active.hp<=2] ⇒ useSkill normal_attack
[p2] when=[defId==1602, dice.geo+omni>=1, dice.total>=3, opp.active.hp<=2] ⇒ useSkill normal_attack
```

**P4（anchor，9/41 条带 `dice.total>=1`）** 同文件：`[opp.threat.lethal==true, …, dice.total>=1] ⇒ switchActive` —— 候选集已被 `plan-player-io.ts:288` 按 `validity === VALID` 过滤，该闸零信息量。

**P5（anchor）** `iterate/plans/deepseek-v4-pro-0813/ctrl.d3.r2.json`：7 条 mulligan 全部带空 `"toss":{}`。

---

## 2. 统计子系统设计

### 2.1 核心纯函数：`src/runtime/plan-oneshot/pattern-stats.ts`（新建）

与 `fields-lint.ts` / `card-face-table.ts` 同层、同风格（纯函数、零网络、无假阳性优先）：

```ts
// 键与家族（导出名定稿）
export function ruleKeyOf(rule: DecisionRuleV1): string
//   sha256(canonWhen ‖ "‖" ‖ JSON.stringify(then))；canonWhen = 各 clause
//   "field|op|JSON.stringify(value)" 排序后 join。priority/reason 不入 key。
export function cloneKeyOf(rule: DecisionRuleV1): string
//   skeleton（when 只留 field|op、then 数字→#）再挖空 self.active.defId
//   与 hand.hasCard.<id> 的 id 槽位。

export interface PatternIssue {
  kind: "cross-scope-dup" | "subset-pair" | "clone-family" | "id-redundancy" | "trivial-dice-gate" | "mulligan-boilerplate"
  ruleRefs: string[]        // formatRuleKey 口径：global:<p> / phase:<id>:<p>
  message: string           // 英文，进 lint 回注与 reflect 注入段
}
export interface PlanPatternStats {
  totalRules: number
  crossScopeDup: { groups: number; extraInstances: number; hoistCandidates: string[][] } // 每组 ruleRefs
  subsetPairs: { count: number; top: Array<{ subsetRef: string; supersetRef: string }> }  // P1b，Top 5；仅跨 scope 对
  cloneFamilies: { count: number; coveredRules: number; maxSize: number; top: Array<{ size: number; ruleRefs: string[]; slots: string[] }> }
  idRedundancy: { skillDefId: number; hasCard: number }   // 纯删候选条数
  trivialDiceGate: { soleTotalGE1: number; doubleDice: number }
  mulliganBoilerplate: number
  reason: { totalChars: number; charsPerRule: number; shareOfPlanBytes: number }
  issues: PatternIssue[]    // 供 fields-lint 转译
}
export function collectPlanPatternStats(plan: GamePlanV1): PlanPatternStats
```

- `hoistCandidates` 的保守判据（无假阳性）：该 ruleKey 出现在**全部** phases（或 global + 全部 phases），且组内各副本的 when 逐字相同。是否保序见 §4.1——统计层只负责列出，hoist 决策交模型。
- `cloneFamilies.top` 截断 Top 5（注入段行数预算，与 cardFaceSection 的 20 行上限同风格）。
- `subsetPairs`（P1b，2026-09-11 补实现）：then 逐字相同（`JSON.stringify(then)`，与 ruleKeyOf 同口径）且一方 when 的条件集合是另一方的**真子集**（条件键 = `field|op|JSON.stringify(value)`，与 canonWhen 同口径；双方 when 非空）的**跨 scope** 对，`top` 截断 Top 5。同 scope 对（同一 rules 数组内的早位遮蔽晚位）已由 `fields-lint` ① 的链级条件包含检查报过，故本项跳过同 scope 对——既不重复报，也解释了实现值必然小于 §1.1 的实测值（含同 scope 对）。措辞与 P2 同级（"review"），合并会改变 first-match 的先后次序。
- portfolio 模式：`collectPlanPatternStats` 逐层调用（general / 各 single），ruleRefs 带层前缀（rule-key.ts 层前缀口径）。

### 2.2 lint 集成：`fields-lint.ts` 新增 kind `"repetition"`

`PlanLintKind` 扩为 `"chain" | "contradiction" | "card-face" | "repetition"`。`lintPlan` 末尾把 `collectPlanPatternStats(plan).issues` 转译为 `PlanLintFinding`（path 取首个 ruleRef）。**不需要新 ctx**（纯结构检查，不依赖 cardFace/deck）。效果：

- author 侧 draft 校验、reflect 侧 draft/patch/final lint 的**现有回注通道自动生效**（agent-loop 已能承载 lint findings 并计入 `counters.lintFindings`），零新管线。
- P3a/P3b/P5 报"safe to delete"措辞；P1 报 hoist 建议；P2/P4 报"review"措辞（不自动判死）。

**author 侧接入（2026-09-13 修正，与实现对齐）**：上文"自动生效"在 2026-09-11 时**不成立**——author 路径当时根本不跑 `lintPlan`（只有 reflect 跑），repetition findings 在 author 侧不回注。现在三条 author 路径都接上了：

| 路径 | 接入点 | 回注方式 | 预算 | 预算耗尽 |
|---|---|---|---|---|
| one-shot（`--turns 1`） | `run-plan-author` 主循环：`validateGamePlan` 通过后跑 `lintPlan(plan, undefined, {repetition})` | findings 转英文 issue 行（`lintIssueLines`）作为"通过校验但 lint 有发现"的重试提示 | `--repair`（同 validate 重试预算；`shouldFeedBackLint(lint, attempt, repair)`） | 最后一次 attempt 一律写入文件并在 console 记录剩余 findings（lint 是 warning，不阻断产物） |
| candidates（`--candidates N`） | `checkCandidateDraft` 校验通过分支 | 同上，回注到候选会话的修复消息 | 每候选 `--repair` | 最后一次 attempt 接受该候选 |
| harness（`--turns >1`） | `mainAgentic` 的 `check` 回调：`lintPlan` 与 `validateGamePlan` 同批算 | `advisoryIssues` 通道（进 feedback 与 `droppedAttempts`，**不进 issueHistogram 的分类桶**）+ `lintFindings` 计数 | 本 run 累计 `--repair` 次（`shouldFeedBackLint(lint, lintFeedbackUsed, repair)`） | 放行并在 `statsNote` 记录（`static lint N findings (retry budget exhausted; accepted as warnings, not blocking)`） |

- **author 侧不传 lint ctx**（`card-face` 第 4 类校核需要 `cardFace`/`deck` 事实表，author 路径不构建）：author 只会回注 ①②③⑤ 类。
- **`--compression-prompt off`（控制臂）**：`PlanLintOptions.repetition=false` 门控复用，⑤ repetition findings 在 author 侧同样不产出、不回注（①②③ 类不受影响）。
- **口径**：author 侧 lint findings 经 `lintFindings` 逐条计入 `issueHistogram.lint`（`card-face`/`repetition` 为按 kind 的子集）与 `counters.lintFindings`/`cardFace`/`repetition`；纯 lint 回注的 draft 记 `droppedAttempts`（沿用"可修复失败回注"预算口径），`rejected[].reasonCode` 固定 `"lint"`（该轮 `issues` 为空、无可分类对象）。**不得**把同一 finding 既放 `issues`（会被 `classifyIssueText` 分进 deadRule/format/closedSet）又放 `lintFindings`——那会让同一 finding 双计，故 author 侧走 `advisoryIssues`。

### 2.3 reflect 注入段：`# Repetition stats`（复用 cardFace 通道）

`run-plan-reflect.ts` 在 `formatCardFaceSection` 旁新增 `formatRepetitionSection(stats, planVersion)`，首轮 user 消息注入点紧跟 cardFaceSection（同一模板串，`run-plan-reflect.ts:838`）。纯机械、不占模块预算、不落模块 kind——与卡面校核同口径。形态：

```
# Repetition stats (pure mechanical structural counts over the base plan; ruleRefs use the same keys as trace/ruleVerdicts)

- Cross-scope duplicates: 3 groups, 6 extra rule instances (delete the copies, keep ONE scope):
  - phase:early_game:20 = phase:mid_game:47 = phase:late_game:66 (identical when+then; hoist to ONE global rule, or keep only the phase where its conditions differ)
- Clone families (same rule modulo character/card id): 4 families covering 15 of 41 rules; largest family (5 members): global:10, global:11, global:12, global:13, global:14 — consider ONE generalized rule (drop the defId condition / use card_tag / skill_type) instead of N unrolled copies
- Id redundancy (zero-risk deletions): 2 rules carry self.active.defId == X while then.skill_def_id already pins skill X*; 9 playCard rules repeat hand.hasCard.X == true for the same X as then.card_def_id (engine candidates are already filtered to payable/in-hand actions)
- Trivial dice gates: 6 rules gate on dice.total >= 1 as their only dice condition (zero selectivity — candidates are already validity-filtered); 4 rules carry two dice gates where one implies the other
- Mulligan boilerplate: 8 entries carry an empty keep/toss {} counterpart (drop the empty key)
- Reason volume: 2409 chars over 41 rules (58.8 chars/rule, 16.2% of plan bytes). Reasons must not grow across revisions.

Treat every line above as a compression issue to fix in this revision — deduplication is a first-class revision goal alongside win-rate fixes. For each group you merge, record ONE verdict with a falsifiableClaim testable by static replay (e.g. "the merged rule keeps the same hit profile as the family it replaces").
```

portfolio 模式：逐层统计、段内按层分节；`--patch` 时提示合并一个家族 = 1 add + N remove ops（预算见 §4.4）。P1b 另占一行（`- Same-then subset pairs across scopes: N pairs (e.g. …) — one when is a strict subset of the other with an identical then, so the pair duplicates one behaviour and differs only by the extra conditions; merge into ONE rule or differentiate the narrower conditions (check first-match order before merging)`），**零对时不显示该行**（与其他行的条件渲染同口径）。

### 2.4 离线扫描 CLI：`plan:pattern-stats`（`cli/run-plan-pattern-stats.ts`，新建）

```
pnpm run plan:pattern-stats <dir...> --out <report.json>   # report.md 落同目录
```

- **发现与去重**：递归找 `version === "GamePlanV1"` 的 JSON；排除旁档（`*.harness/reflection/replay-report/anchor/anchor-assertions/alternates/candidate-review/prompt/transcript` + `plan_trace/game_state_log/summary/portfolio*/tournament.*`）；**按 planId 去重**（606 文件 → 342 唯一树；不去重则跨树复用率从 77.9% 虚高到 91.2%）。
- **分桶**：从路径解析 `(dataset, model, arm, deck, round)`（anchor-exp 形态 `iterate/plans/<model>/<arm>.d<N>.r<M>.json`；plan-oneshot portfolios 形态 `portfolios/<cfg>/<model>/<ver>/<idx>/plans/*.r<N>.json`；candidates-ab 形态 `plans/<model>/<cand|single>.d<N>.json`；baseline 归档 `plan.side<N>.json` 按 run 目录名）；解析不出归 `unbucketed` 桶，不丢数据。**2026-09-13 追加 flat-plans 形态**：`…/plans/<label>.r<N>.json`（父目录 basename = `plans`）→ `form="flat-plans"`、`model="(unknown)"`、`arm="(flat)"`、`deck=label`、`round=N`（portfolio 判据优先）；该形态 model/arm 未知，护栏注明不进跨模型对比。解析器抽到 `cli/pattern-bucket.ts`（单测 `pattern-bucket.test.ts`）。
- **聚合**：每桶输出 §2.1 各指标的均值/总量；跨代对齐键 = `(dataset, model, arm, deck)`，round 为桶内序号（不同 deck 的 r0 不是同一时间点）；附 P7 保留率（相邻代 distinct ruleKey 交集比）。
- **口径护栏**（写进 report.md 头部）：anchor/ctrl 臂分列不池化；单代桶（deepseek-v4.1-flash 仅 8 棵 r0）不进跨代表；每桶树数 <10 时标注"形态示例，不做跨模型结论"。
- 只读输入目录、只写 `--out`，与 `plan:organize-export` 的授权边界一致。

### 2.5 跨代趋势与计数写入文件

- `HarnessStats.counters` 增 `repetition` / `repetitionFixed`（与 `cardFace`/`cardFaceFixed` 同口径：draft/final 的 repetition findings 数、合并后被消掉的组数）；`issueHistogram` 增 `repetition`。
- `scripts/ops/aggregate-generations.ts`：trend.json/trend.md 增列（旧产物缺字段按 0，与 cardFace 增量同处理）。
- **`docs/oracle-free-harness-metrics.md` 同步**：新增小节食录产物 schema（pattern-stats CLI report、reflect 注入段、counters 列），遵循"改动计数口径或产物字段时须同步更新"的包内约定。

---

## 3. 提示词设计（追加文案，英文，挂载点明确）

设计原则：① 给**机械判据**而非口号（模型可自检）；② 给**安全等价论证**（为什么敢删）；③ 把压缩设为**一等修订目标**（与胜率修订并列，且要求 falsifiableClaim）；④ 不诱导过度合并（priority first-match 的先后次序是红线，见 §4.2）。

### 3.1 `prompts/author-system.md` —— 新增一节（插在 `# Planning advice` 之前）

```markdown
# Rule economy (hard requirements)

Write each behavior exactly once. The engine executes this tree decision point by
decision point and the full tree is re-read on every reflective revision — every
redundant rule is paid for twice.

- **No cross-phase copies.** A rule that must hold in every phase belongs in the
  global `rules` array; phases are ONLY for behavior specific to that phase. Never
  copy the same when+then into multiple phases — at runtime only the first matching
  phase enters the chain, so the other copies are dead weight.
- **No unrolled clones.** Before writing a second rule that differs from an existing
  one only in a character defId, card defId, or a numeric threshold, ask: does the
  condition actually discriminate? Prefer ONE generalized rule:
  - drop the `self.active.defId ==` condition when the rule applies to any active
    character (the engine only matches skills/cards the active character can use);
  - use `skill_type` instead of enumerating `skill_def_id`s of the same type;
  - use `card_tag` / `require_tag` instead of one rule per card of the same class;
  - use the engine's runtime preview (`kills: true`, `damage_min`) instead of a
    static kill-line ladder over HP/summon-count/aura — the preview is exact, your
    arithmetic is not, and one rule with `kills` replaces the whole ladder.
- **No zero-information gates.** The candidate list is already filtered to valid,
  payable actions. `dice.total >= 1` is always redundant; do not stack a second dice
  gate that the first one already implies. Gate on the exact cost form
  (`dice.<element>+omni >= <cost>`) and nothing looser.
- **No id repetition.** When `then.skill_def_id` is given, do NOT also write
  `self.active.defId ==` for the same character (the skill id already implies the
  owner). When `then.card_def_id` is given, do NOT also write `hand.hasCard.X == true`
  for that same card (an unplayable card produces no candidate anyway).
- **Mulligan:** keep OR toss per entry, never an empty `{}` counterpart.
- **`reason`: one sentence, ≤120 characters, stating the numeric basis or the
  tactical purpose — never restating the when/then values.**
```

> 2026-09-13 补一条（§6 修正 1）：该节末尾追加了"删可用性闸是要求、不是回归"的交叉引用 bullet（`prompts/rule-economy.md` 末条），并同步在 reflect 两变体声明 `availability-miss` 良性 / `constraint-miss` 才是死规则信号。

### 3.2 `prompts/reflect-system.md` 与 `prompts/reflect-system-engine-only.md` —— Discipline 追加三条 + 证据段说明

Discipline 列表追加（两个变体同文案）：

```markdown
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
```

证据段说明（接在 `# Decision-point evidence` 章后新增一段，两变体相同）：

```markdown
If the input contains the `# Repetition stats` section, it is a pure mechanical
structural count over the base plan (duplicate rule groups, clone families,
id-redundant conditions, trivial dice gates, mulligan boilerplate, reason volume),
with ruleRefs in the same key format as ruleVerdicts. It is computed locally from
the plan itself — no game data — and is authoritative for structure: resolve it
like the card-face checks, independently of the battle evidence.
```

### 3.3 `prompts/harness-patch-reflect.md` —— patch 协议追加一段

```markdown
# Deduplication with ops

Merging a duplicate group or clone family = at most ONE `add` (the generalized
rule, or nothing if one member is already the right general form) plus one `remove`
per redundant ruleRef. A family of N copies therefore costs at most N+1 ops, not
N revisions — deduplicate whole families in a single command instead of spending
one command per copy. Removed rules need no verdict beyond the merge verdict's
falsifiableClaim; the static-replay verification after each merge is the check
that matching behavior was preserved.
```

### 3.4 不放进提示词的部分

- P7（反思冻结）是**实验治理指标**，不给受测模型看（它描述的是反思回路本身）；只进 plan:pattern-stats 报告与 trend。
- P5 空键由 `autoRepairPlan` 顺带规范化（与 normalizePlanNumericFields 同通道），lint 仍报，双保险。**已实现 2026-09-11**（§5 第 9 项）；**2026-09-13 修订**：判据统一为"任一键为空对象 `{}` 即视为该键不存在"，删空键后若两键皆无（含原本只有 `{keep:{}}` / `{toss:{}}` 的零信息条目）→ **整条移除该 mulligan 条目**并记 `dropped`（此前只删一个空键、条目必留）。因此 **mulligan 条数口径随修复变化**：修复后条目数可能比进入修复前的稿子少（`validate` 的 "needs keep or toss" 判据同步把 `{}` 当不存在，P5 统计仍按修复前的原稿报，双保险不变）。口径注记见 `docs/oracle-free-harness-metrics.md` §5.7 / §12。

---

## 4. 安全边界（什么能机删、什么只能提示）

### 4.1 P1 跨 phase 逐字副本：删副本零风险，hoist 有顺序 caveat

运行时 `phases.find()` 每层只让**首个 when 全真**的 phase 进链，其 rules 前置到 global 之前、各自按 priority 稳定排序（`rule-chain.ts`、`plan-player-io.ts:331-356`）。同规则写 N 份，任一时刻最多 1 份进链，其余是死重——**删副本本身不改变任何决策**。
hoist 到 global 的唯一 caveat：移动后该规则从"phase 规则之前"变为"phase 规则之后"，相对 phase 特有规则的顺序可能改变。保守保序判据（统计层只做检测、不做自动改写）：该规则在每个 phase 内的 priority 都**低于**（数值大于）该 phase 所有非重复规则时，hoist 保序。不满足则由模型在 verdict 里显式确认重排意图，静态回放 diff 兜底。

### 4.2 P2 克隆家族：不自动合并

priority 序 first-match，合并改变同 priority 内的先后次序；且部分家族成员可能携带 preview 看不到的判别条件（不同费用、不同目标）。lint/注入段只做"报给模型 + 给泛化写法菜单（drop defId / skill_type / card_tag / kills preview）"，合并决策与顺序确认交模型，`verifyPatchAssertions` 静态回放 diff 作兜底。

### 4.3 P3 id 自冗余与 P5 空键：纯删零风险

候选集已被引擎按 `validity === VALID` 过滤（`plan-player-io.ts:288`）：`then.skill_def_id` 钉死的技能只属于其角色，`then.card_def_id` 钉死的卡不在手就无候选——对应 when 条件删除后匹配集逐点相同。模型自己在 whale 语料 reason 里也承认（"candidates are already filtered to payable actions"）。P5 是字节级样板。

### 4.4 patch 预算注意

ruleRef 以 `phase:<id>:<priority>` 寻址（`rule-key.ts`）：一个 3-phase 重复组在未去重前改一个行为要 3 个 op（默认 `--max-patch-ops` 8），去重本身回收后续所有修订的预算。这本身就是让模型尽早去重的激励，写进了 §3.3。

---

## 5. 实施清单

| # | 项 | 文件 | 验收 | 状态 |
|---|---|---|---|---|
| 1 | pattern-stats.ts 纯函数 + colocated 测试 | `src/runtime/plan-oneshot/pattern-stats.ts` + `.test.ts` | 对 §1.2 样例树跑出 §1.1 数字（容差内）；`pnpm check` 0 错误 | ✅ 已实现 2026-09-11（§1.1 对账见 `docs/oracle-free-harness-metrics.md` §12「已知口径差异」） |
| 2 | fields-lint kind `"repetition"` | `fields-lint.ts` | 样例树 lint 出 P1/P3/P5 findings；无 ctx 时行为不变 | ✅ 已实现 2026-09-11（第 5 类纯结构、不需要 ctx；①②③ 类行为逐字节不变） |
| 3 | reflect 注入段 + counters | `run-plan-reflect.ts`、`cli/agent-loop.ts`（HarnessStats） | engine-only 跑 1 轮，prompt.txt 含 `# Repetition stats`，harness.json 含新 counters | ✅ 已实现 2026-09-11（渲染器拆到 `cli/repetition-section.ts` 以便单测；counters 见 `oracle-free-harness-metrics.md` §7.1；实跑待凭据） |
| 4 | plan:pattern-stats CLI | `cli/run-plan-pattern-stats.ts` + package.json script | 对 `output/` 全量跑出 report.json/.md，数字与本文 §1.1 对账 | ✅ 已实现 2026-09-11（报告 schema 见 `oracle-free-harness-metrics.md` §12） |
| 5 | 提示词三处 | `prompts/author-system.md`、`reflect-system.md`、`reflect-system-engine-only.md`、`harness-patch-reflect.md` | `plan-prompts.test.ts` 更新；泄漏审计（prompt 英文、无中文段）通过 | ✅ 已实现 2026-09-11（新增文案逐字采用 §3.1/§3.2/§3.3；测试钉住节标题、位置与"无中文"） |
| 6 | 跨代趋势列 | `scripts/ops/aggregate-generations.ts` | trend.md 增列，旧产物缺字段按 0 | ✅ 已实现 2026-09-11（repetition / repetitionFixed 两列） |
| 7 | 口径文档同步 | `docs/oracle-free-harness-metrics.md`、本文件入 `docs/INDEX.md` plans 表 | — | ✅ 已实现 2026-09-11（§2 产物行 / §5.7 注入段 / §7.1 计数 / §12 报告 schema） |
| 8 | 效果验证臂 | 同配置跑 r0→r3 对照（带/不带压缩提示词） | plan:pattern-stats 报告：clone 覆盖率、mulligan 条数、chars/rule 三代斜率由正转负；winRate/coverage/thenMiss 无回归（消融臂判据同口径） | ✅ 已实现 2026-09-13（**真双臂同模型对照** `output/compression-ab2-20260913`：A 起草期决定性生效（规则 46 vs 99、clone 13.0% vs 57.6%）、B 反思期去重生效（去重 op 17.4% vs 2.2%）、C 回归闸通过；mulligan 判据仍空转，见 §6「2026-09-13 双臂对照」） |
| 9 | P5 空键 autoRepair（§3.4 "双保险"第二腿） | `validate.ts`（`autoRepairPlan`，与 `normalizePlanNumericFields` 同通道） | 空 `keep:{}`/`toss:{}` 删净、字节级不改变含义（执行侧 `if (rule.keep/toss)` truthy + cardDefId/cardTag 判据不变）、`dropped` 记录、validate 无回归 | ✅ 已实现 2026-09-11（两键皆空时只删 `toss` 保留 `keep`，避免撞 validate 的 keep/toss 闸；调用方 planId 在修复后重算） |
| 10 | P1b `subsetPairs`（§1.1 遗留字段） | `pattern-stats.ts` + `cli/repetition-section.ts` + `cli/run-plan-pattern-stats.ts` | 跨 scope 真子集对计数 + Top 5 + `"subset-pair"` issue（review 级，经 fields-lint ⑤ 泛型转译自动生效）+ 注入段一行（零对不显示）+ CLI 总量/均值 | ✅ 已实现 2026-09-11（同 scope 对由 fields-lint ① 覆盖不重复报） |

## 附录 A：实证复现

`cd packages/gi-agent/output && node _analyze-dup.mjs`（约 10s，纯本地无网络；另有 `_analyze-{deep,examples,retention,final}.mjs`）。这些是一次性分析脚本（未入 package.json），plan:pattern-stats 落地后其判据以 `pattern-stats.ts` 为准、脚本可删。

---

## 6. 2026-09-11 实验修正（压缩提示词基本可用性检查臂的机制反噬）

> 实证报告：`packages/gi-agent/output/compression-ab-20260911/reports/summary.md`（deepseek-flash × 2 副牌 × r0→r2，处理臂 = 本文 §3 全部压缩机制；对照 = 历史 anchor-exp-v40 语料，非同批控制臂）。
> 落地日期：2026-09-13。口径同步见 `docs/oracle-free-harness-metrics.md` §3.2/§3.3/§5.4/§5.8/§10.13。

**摘要（三条）**：

1. **thenMiss 告警锚点与 §3.1「No id repetition」直接对立**（报告 §5 问题 1）。删掉 `hand.hasCard.X == true` 这类"候选可用性"闸后（候选集已被引擎 `validity` 过滤、行为逐点等价），每个"手牌无此卡"的决策点都记一次 `perRuleThenMiss`——处理臂 r0 达 **3.0–3.4 次/决策点**，历史同牌参照读数 0.015–0.10（**约 30–90 倍**）。engine-only 反思臂的"thenMiss 归零"锚点于是把修订预算花在**加回被禁的闸**上：4 代 9 个 patch / 50 个 op 中真正的去重 op 仅 3–4 个，其余 ~46 个 op 全在 thenMiss⇄覆盖率之间来回（d0 r2 turn1 加 6 条、turn3 全撤）。
   **修正**：thenMiss 机械二分——`availability-miss`（候选集里根本没有 then 所指的动作种类/卡/技能，良性、**不是**死规则信号、不得靠加回可用性闸压制）vs `constraint-miss`（同种类候选存在但被 then 自身过滤条件筛光，**这才是**死规则信号）。trace 新增 `thenMissAvailability[]` / `perRuleThenMissAvailability`（并列计数、`perRuleThenMiss` 口径不变），reflect 零匹配告警改用 constraint 口径 + availability 信息行，三处 prompt 补声明，判据见 `action-match.ts classifyThenMissKind`（纯机械、零假阳性优先）。
2. **`--max-tokens` 默认 32768 对 deepseek-flash 反思轮偏紧**（报告 §5 问题 2）：15 轮中 **2 轮**被截断（d0 r2 turn2 整轮 244,721 prompt tokens 作废）。reflect 路径默认提到 **65536**（`run-plan-reflect.ts DEFAULT_REFLECT_MAX_TOKENS`，`--max-tokens` 仍可覆盖）。
3. **本臂的两个压缩指标未达预期**（判读 A/B：reason chars/rule 斜率仍为正、clone 覆盖率下降幅度与参照读数同量级），且**未跑同批控制臂**（模型标签差异是最大混淆项）。为此补 **§5.8 压缩提示词 A/B 开关**（`--compression-prompt on|off`，默认 on）：控制臂与处理臂同代码、仅提示词/注入回到压缩改造前形态（① author `# Rule economy` 节 ② reflect Discipline 去重三条 + Repetition 说明段 ②b patch 去重节 ③ `# Repetition stats` 注入段 ④ fields-lint 第 5 类回注），off 态字节参照值由 `plan-prompts.test.ts` 与 `output/_refactor-20260913/verify-prompt-parity.mts`（10/10 byte-exact）钉住。

**对本文档其余部分的修订**：§1.1 P3/P4 的"候选集已被引擎过滤"论证**依然成立**（`plan-player-io.ts` 的 `validity === VALID` 过滤），但**该论证不能推出"删闸后 thenMiss 探针不变"**——删闸把"该规则零候选"从"when 不匹配"变成"when 匹配但 then 零匹配"，探针判据随之改变。因此 §2.3 注入段的措辞纪律（"treat every line as a compression issue"）必须与 thenMiss 二分口径同时生效，否则模型会在两条机械判据之间来回。

**遗留**：换轴/换闸类修订的消融判据仍用 thenMiss 总量（`docs/oracle-free-harness-metrics.md` §10.13 ③）；本臂未跑同批控制臂，§1.1 的压缩效应主张仍待 `--compression-prompt off` 控制臂实证。

---

### 2026-09-13 双臂对照（compression-ab2：treatment=on vs control=off）

> 实证报告：`packages/gi-agent/output/compression-ab2-20260913/reports/summary.md`（deepseek-flash × 2 副牌 × r0→r2，24/24 步成功、34 次 LLM 调用、wall 21.9 min）。
> 与本文件 §1.1 的关键差异：**同模型 / 同代码 / 同牌表 / 同 seed 的真 A/B**，唯一自变量 = `--compression-prompt` 旗标（两臂 author **user** prompt 逐字节相同，`diff` = IDENTICAL；差值只在系统提示词，2,754 chars = `rule-economy.md` 逐字节长度）⇒ 起草期差异可干净归因。
> 口径同步：`docs/oracle-free-harness-metrics.md` §2 / §3.2 / §3.3 / §5.4 / §5.8 / §10.13 / §12。

**判读（三条）**：

1. **A（起草期）✅ 决定性生效**——`# Rule economy` 是唯一自变量，效应方向与设计一致：
   - r0 规则数 **46 vs 99**（−53.5%）、clone 覆盖率 **13.0% vs 57.6%**（−44.6pp）、clone 家族 2 vs 20、crossScopeDup **0 vs 23**、`hand.hasCard.X` + `then.card_def_id` 双写（P3b）**0 vs 54**、`dice.total>=1` 唯一闸（P4a）**0 vs 17**；
   - 计划字节 **0.34×**（46,171 vs 136,847）、reason 总量 **0.27×**（9,304 vs 34,755）、臂级规则数 **0.48×**（139 vs 287）；
   - 稳定性侧面：处理臂 2/2 一次 attempt 过 JSON 校验，控制臂 4/6 次 attempt 产出**非法 JSON**（用满 `--repair 3` 预算）。
   注意 N=1 树/臂/牌（幅度远超单树噪声量级，归档为"**方向坐实、幅度待重复**"）。
2. **B（反思期去重）✅ 生效**——去重类 op 占比 **17.4%（4/23）vs 2.2%（1/45）**（上一轮同口径 6%），且唯一一次成体系家族合并从 r2 **提前到 r1**（treatment d1 r1：3 op 完成"early_game:42 + mid_game:50 → 一条通用铺场规则"，与 patch `## Deduplication with ops` 的"一个家族 = 1 add + N remove"逐条吻合）；上一轮"**加回可用性闸**"病征归零——`hand.hasCard` 在 4 代 23 个 op 中出现 **0/23**（控制臂仍重演"加闸 → 回滚"弯路）。
3. **C（回归闸）✅ 通过**——winRate 无方向性恶化（N=20/代，1σ≈±11pp）；coverage/fallback 无恶化，处理臂 r1 起追平；constraint-miss 绝对量级同量级（d0 全代 527/583/571 vs 554/564/541）。代价明确且可解释：处理臂 r0 少 53% 规则 ⇒ d0 起草代配对 coverage −6.71pp，一代反思后消除。

**thenMiss 二分的作用（从病征降级为读数）**：同现象仍在（treatment 4.05–4.33 次/决策点 vs control 0.32–0.36），但 90% 被拆解为**良性 availability**，模型不再据此收紧 `when`——§6 上一节记录的"thenMiss 告警锚点与 Rule economy 直接对立"被解除。代价是分类器的判定边界暴露出来（见下"本轮落地 2"）。

**本轮落地（对应报告 §4.4 的问题 1/2/3）**：

1. **author 侧旁档补齐（问题 1）**：`<out>.prompt.txt` 由"只落 user 段"改为落 `# SYSTEM\n\n…\n\n# USER（首轮）\n\n…` 全文（与 reflect 的 `promptOut` 逐字同构），由 `plan-prompts.ts` 的 `formatPromptSidecar` + `authorSystemPromptFor`（各路径同一构造：one-shot / `--candidates` / `--turns>1`）保证"旁档 == 实发提示词"；多轮路径逐轮原文照旧在 `<out>.transcript.jsonl`。
2. **thenMiss 扩第三类 `preview-filtered`（问题 2）**：`kills:true` / `damage_min` 的落空与"候选集里没有带该 tag 的牌"的 `card_tag`/`require_tag` 落空从 constraint 中摘出（判据见 `action-match.ts classifyThenMissKind` ⑤⑥，宁漏不错）；trace/summary 增 `thenMissPreviewFiltered` / `perRuleThenMissPreviewFiltered`（与 availability 同形态：子集、必落 summary 字段、旧产物按 0），零匹配告警仍只吃 constraint，两个良性子集合并进同一条信息行。
3. **`plan:pattern-stats` 扁平 plans 分桶（问题 3）**：`…/plans/<label>.r<N>.json` 由 `unbucketed` 改归 `flat-plans` 桶（model/arm 未知 → 哨兵 `(unknown)`/`(flat)`，护栏声明不进跨模型对比），rollups（含 P7 保留率）对本语料形态恢复出表。

**遗留（本文件口径层面）**：① `mulliganBoilerplate`（P5）在两臂 12 棵树继续全 0——需要换语料形态（含换牌决策的 run）才能在闭环里验证（→ 见 §7 测试对局）；② ~~消融臂判据仍用 thenMiss **总量**~~（**2026-09-13 遗留批已改 constraint 口径**，`oracle-free-harness-metrics.md` §9/§10.13 ③）；③ 三分类口径**未**回写 reflect 系统提示词的二分措辞（基座提示词字节参照值与本轮 A/B 可比性优先），后续若要回写需重生成 `plan-prompts.test.ts` 的 off 态 sha256 参照值（重钉流程已三轮实操，见 §7）。

---

## 7. 2026-09-13 遗留批 + i18n 最后阶段 + 交接待办

### 7.1 遗留批（commit `9e48e9af`）

- **消融臂 thenMiss 首要判据改 constraint 口径**（总量 − availability − preview-filtered，逐键下界 0；旧产物回落总量并标 legacy，report 每臂带 `thenMissBasis`；`--top` 排序主信号同口径）。真实 d0/r0 对账固化为单测：纯良性规则 `global:14`（643 次落空全 availability）在总量口径下假阳性 supported、constraint 口径正确回落 inconclusive。
- **author 侧 lintPlan 回注贯通**（§2.2 曾宣称"自动生效"但实现未接）：one-shot / `--candidates` / `--turns>1` 三路径在 validate 后跑 lintPlan（无 ctx → ①②③⑤类），findings 英文回注重试计入 `--repair` 预算、耗尽一律放行不阻断写入文件；harness 新增 `advisoryIssues` 通道防 issueHistogram 双计。
- trend 增 `thenMissAvail`/`thenMissPF` 列（legacy/中间产物双标注）；mulligan 空 `{}` 键统一视为不存在、两键皆空整条移除（口径变化见 metrics §10.14）；注入段英文化第一批。

### 7.2 i18n 最后阶段（commits `ccbb4102` / `c4f8fece` / `3e4ef781` / `d5760476`）

prompt 文案统一英文约定的全面落地：modules.ts 模块正文 → prompts 散文（`胜率区间`→win-rate interval、`龟缩化`→turtling）→ D6 标签抽单一来源（`d6-labels.ts`）→ 回注 issue/校验错误/digest 标签/费用展示（`3雷+2充能`→`3electro+2energy`）→ evidencePack 产品文本（organize-export 四件）。**OFF_BASELINE 三次重钉**（流程：parity 对账 diff 白名单化审查 → 重算 sha 钉入 `plan-prompts.test.ts`，报告 `output/_refactor-20260913/parity-report-20260913{b,c}.txt`）；**compression-ab2 控制臂可复现性自第二次重钉断点**（复现用实验目录归档的 prompt.txt）。顺带修复两个既有缺陷：`String.replace` 的 `` $` `` 替换行为致系统提示词前缀 2.6KB 重复插入（AST 全树 9 处动态替换点全改 replacer 函数形态）；organize-export 组装处 `indexOf("逐决策点：")` 自模块英文化后恒 -1 的断耦合。deepseek-flash 基本可用性检查（8 调用 $0.133，产物 `output/i18n-smoke-20260913/`）实证系统提示词与模块正文全英文、模型无异常反应。**设计保留**：威胁读数 token（`威胁:`/`斩杀!` 等）与卡名/术语 gloss 保持中文；console 日志保持中文。终扫留档：`output/_refactor-20260913/i18n-final-sweep-20260913.txt`（AST 口径；output/ 为 gitignored 过程证据）。

### 7.3 交接待办（新对话以此为入口）

1. **organizer 提示词是否英文化——待决策**：`scripts/ops/organize-run.ts` 的 organizer 任务指令模板（mentions/practice 两任务的 `# 任务：…`/`要求：…` 散文）是中文，属 organizer 工作流（WP4 B案）的提示词设计本体；plan-oneshot 的"prompt 统一英文"约定**不自动覆盖**它。若决定英文化，注意其引用的 evidencePack 标签已随 `d5760476` 英文化（引用处需同步）。
2. **mulligan P5/P7 判据验证——另开测试对局**（whale 语料决策不进正式实验）：产物 `output/mulligan-probe-20260913/`（报告 `reports/summary.md`）。**deepseek-flash × r0→r2（10 局/代 mirror，engine-only）结果**：三代均 10 条 mulligan（6 keep-only + 4 toss-only，0 双键、0 空 `{}`），跨代条目 key 保留率 **100%/100%**（add/remove/修改全 0，比规则链 95.0%/81.0% 更极端）；mulligan 段真实执行（10/10 局 seq=0 switchHands 匹配 `opening:0`，9/10 局实际换牌）；autoRepair P5 新口径实战通过（合成空键 13→11 条、dropped 文案区分"删空键/整条移除"、修复后 validate OK）。**结论**：① P5 在 anchor 老语料从未空转（iterate/plans 260 树 2209 条、P5=408，与 §1.1 同口径）；P5=0 的是 2026-09-13 后新起草语料，根因 = 现行提示词下模型只写单键条目 + autoRepair 写入文件前清空键 ⇒ **P5 在新语料上结构性恒 0，非判据故障**（构造语料实测判据/注入段/修复通路正常）；② P7 mulligan 维度读数清晰（0 变化、100% 保留）。**qwen3.8-flash 同牌对照**（`output/mulligan-probe-qwen-20260913/`，21 调用 / 98.1 万 tokens）：四方 prompt 逐字节相同（md5 `8f293033…`）——qwen 在 32768 预算下 4/4 attempt 全部 `finish_reason=length`、content 空（reasoning 118k–127k 字符吃满上限）**无产物**；给足预算（200000）连续 3 次产出合法树（completion 77k–97k）；关思考臂写入文件树含 **4 条 mulligan**（tag 键形态，无空 `{}`），reflect r1 后 4 条逐字节冻结。**归因结论**：提示词**是**诱导 mulligan 的，两模型都写（deepseek 10 条 / qwen 4 条，均单键、无空 `{}`）；"不写"是 qwen 通道的输出预算截断（每棵树输出 token 为 deepseek 的 2.5–3 倍），非提示词不诱导、非 deepseek 个体偏好。另获两条直接证据：① qwen 原稿**确实写了** `{}` 样板键，被 autoRepair 字节级归一化删除后才写入文件（日志 `removed empty keep/toss {}`）——P5 在现行写入文件口径上结构性不可触发的直接实证；② P7 的 ruleKey 口径天然不含 mulligan 维度（opening 全段只有一个 `opening:0` 键），mulligan 条数趋势只能旁路机械算（§7.3⑥① 的 CLI 增列建议因此成立）。两探针共同结论：**P5/P7 判据端到端可读；P5 对新语料恒 0 是"模型不写空键 + autoRepair 写入文件前清除"的结构性结果，判据本身经构造语料验证正常**。**harness 路径补验**（`output/qwen-harness-verify-20260913/`，env 链修复后默认配置 + `--stream`）：qwen3.8-flash × `--turns 3` 一次通过——28 规则树 validate OK、`reasoningOnly.failed=0`、**8 条 mulligan**（7 keep cardTag + 1 toss defId，无空 `{}`）、completion 110,958（reasoning 94,891）装进 env 给的 128000 预算、wall 30min。附带教训：**长推理端点非流式必撞网关 300s 空闲超时**（非流式 8 重试全 `fetch failed` 报废 ≈60min，`--stream` 一次通过），已写入 AGENTS.md author 行。
3. **三分类措辞回写 reflect 系统提示词**（§6 遗留 ③）：需在意的只是再走一次 OFF_BASELINE 重钉（流程见 §7.2）。
4. **compression-ab2 语料无 `perRuleThenMissPreviewFiltered` 字段**（批跑介于两次提交之间）：如需 preview-filtered 参与的干净对账，用当前代码按同 config 零 LLM 确定性重跑批跑。
5. **one-shot author 健壮性缺陷（mulligan 探针实测复现）**：deepseek-flash 起草 reasoning 吃满 `--max-tokens` 32768 → JSON 截断，one-shot 路径**无 harness 的 reasoning salvage 兜底**，deck d0 连失败两次浪费 7 次调用 ≈$0.12（证据 `output/mulligan-probe-20260913/_driver/` 的 4 份 reasoning dump）。**2026-09-13 部分修复（`077158c8`）**：author 默认 32768→65536（与 reflect 对齐），且输出上限 env 链接通（`.env` 的 `deepseek_max_tokens`/`qwen_max_completion_tokens`/`glm_max_tokens` 此前全仓零读取；解析 = 旗标 > `OPENAI_MAX_TOKENS` > 供应商变量 > 默认，`llm.ts resolveMaxTokens`；修复后实测 qwen→128000 / deepseek→384000 / CLI 旗标覆盖优先）。**仍遗留**：one-shot 路径无 reasoning salvage（harness 有），reasoning 模型的答案留在思考链时 one-shot 只能整轮报废——qwen 探针实测该形态在 32768 下 4/4 attempt 全灭（`finish_reason=length`、content 空）。
6. **CLI 小问题（探针实测）**：① `plan:pattern-stats` 的 P7 表无 mulligan 列——"条数跨代 0 变化"只能旁路机械算，建议 rollups 增 `mulliganEntries`；② 扫 `plans/` 子目录作根时全 unbucketed、读不到 P7（需扫含 `plans/` 的父目录匹配 flat-plans 形态）——护栏已有提示，可考虑自动上探；③ P5 与 autoRepair 口径缝：单键 `{keep:{}}` 被整条移除但不计入 P5（P5 判据要求两键俱在）——按"宁漏不错"可接受，改判据则需同步 §4.3 论证；④ one-shot author 不落 usage 旁档（reflect 落），成本只能估算；⑤ 失败 attempt 的中间 plan JSON 不写入文件（只落 `.attemptN.reasoning.txt`）——"校验失败但已含目标特征"的中间树无法事后取数（qwen 探针实测：qwen 原稿写空 `{}` 键的证据只能从 autoRepair 日志推，取不到原稿本体）。
7. **思考强度档 A/B（`--thinking-effort` high vs max，2026-09-13 实现 `f378aec8`）**：透传/溯源/生效佐证口径已写 `oracle-free-harness-metrics.md` §5.9。实验 `output/effort-ab-20260913/`（2 臂 × 4 卡组 × r0→r2，84 次 LLM 调用 / 2040 引擎局 / $2.04 / 100min，报告 `reports/summary.md`）**结论**：① **参数真实生效**——author 负载两臂 reasoning_tokens 零重叠完全可分（high 28.9k–64.4k vs max 80.5k–135.2k，δ=−1.000，p≈1.8e−5）、reflect 部分可分（δ=−0.467）、成本耗时同向放大（max = 2.04× 美元 / 2.57× 墙钟）；toy prompt 探针复跑呈**倒置**单调（low>high>max）⇒ 小探针不可用于判生效性，口径已写 §5.9。② **强度无实质差异**——vs-random r1 起两臂全 100% 饱和（天花板效应）；补充 vs-baseline 臂显示两臂反思都真实提强（high +7.9 / max +9.2 pp/代，8 链 7 条正斜率），r2 收敛 84.2% vs 83.3%；跨臂对抗 high 侧 45.3% 的劣势全部来自 d1 一副牌（25.6%，其余 ≥48.9%），每格 N=30 不足以断言 max 系统性更强。③ 树形态差异真实但不转化为胜率：max 的 r0 树 ~1.9× 大（规则 27.8 vs 19.8、reason 1542 vs 667 字符）、r1→r2 保留率更高（87.4% vs 76.8%）。④ 回归闸通过（coverage 单调升、fallback 单调降、constraint 24 格仅 4 格非 0）。⑤ **判定：high 是单位成本更优默认档**；max 仅在需要更大树/更高保留率时有意义。顺带修复：reflect `finalizeMerged` 漏写 `sampling.reasoningEffort`（实验实测 16/16 reflect 树缺失，透传没断、溯源漏写）+ `game-plan-v1.ts` 的 sampling 类型补声明（此前靠 spread 绕过 excess-property 检查）。**历史 16 棵 reflect 树不就地回填**（sampling 参与 computePlanId 内容寻址，补写必改 planId ⇒ 数千份已烙旧 id 的证据文件失联，违反"内容变 ⇒ planId 变"不变量）——改以显式溯源表 `reports/reflect-effort-provenance.{md,json}` 补记（16/16 线上实发档位与臂一致）；复跑验证修复后 reflect 产物 sampling 三键齐全。
