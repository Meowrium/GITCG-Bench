# 脚本台账（option sequences · P1/P2）数据契约 v1

> **状态：冻结（2026-10-01）**。本文件是 `plan-tree-viewer` 三个写入面
> （`script-ledger-export.ts` / `build-manifest.mjs` / `viewer.js`）之间的**唯一形状约定**。
> 改形状 = 改本文件 + 三面同步；不得只在一边加键。
>
> 背景：管线已升级到**骨架 v3**（`output/option-seq-stacked2-20260930/REPORT.md`）——
> 脚本步带**骰费可用性闸**（`dice.<元素>+omni >= N`）、`then` 用 `skill_type`（不再 pin
> `skill_def_id`）、`after_exhausted: "restart"`（游标归零重跑，trace 新事件 `restart`）。
> 这些在 viewer 里**此前完全不可见**（viewer 从不读 `plan_trace.json`，也不读
> `intents[].script`）。

## 0. 权威来源（不得在 .mjs / 浏览器侧重写判据）

| 事实 | 唯一来源 |
|---|---|
| 脚本 schema（`steps` / `checkpoint` / `on_step_miss` / `on_checkpoint_fail` / `after_exhausted`） | `src/runtime/plan-oneshot/game-plan-v2.ts` |
| trace 事件词表 `advance / step_miss / checkpoint_fail / abort / exhausted / restart` | 同上 `ScriptEventV2` |
| 归因键 `intent:<id>:script:<k>` | `src/runtime/plan-oneshot/rule-key.ts`（`formatRuleKey` / `intentScriptStepsOf`） |
| 逐意图 / 逐步脚本读数、事件计数 | `src/runtime/plan-oneshot/mesh-stats.ts`（`collectMeshStatics` + `aggregateMeshTraces`） |
| 策略拆分（frozen / skip）与比率口径 | **本文件 §3**（`option-seq-skeleton.ts` 的报告口径的逐字复刻；mesh-stats 不拆策略） |

## 1. 产物文件 `output/_viewer/script-ledger.json`（`PlanTreeScriptLedgerV1`）

```jsonc
{
  "version": "PlanTreeScriptLedgerV1",
  "generatedAt": "2026-10-01T…Z",
  "source": {
    "manifest": "<abs path>",
    "manifestGeneratedAt": "…" | null,
    "root": "<abs output dir>",
    "judgement": "<sha256 前 12 位>",
    "judgementFiles": ["…"],
    "trees": 1271,       // manifest 里的树总数
    "computed": 3,       // 真算过的（有脚本面）
    "reused": 0,         // --prev 增量复用
    "skipped": 1268,     // 无脚本面的树（不读 plan、不读 trace）
    "failed": 0,
    "traces": 48         // 读过的 plan_trace*.json 文件数
  },
  "trees": {
    "<manifest tree.key>": {
      "relPath": "option-seq-stacked2-20260930/plans/d0.json",
      "planId": "1f9d1e6b9e8e",
      "mtimeMs": 1759…, "size": 22202,
      "traceSig": "a1b2c3d4e5f6",   // trace 集合指纹（相对路径+size+mtimeMs 的 sha1 前 12 位）
      "compact": { /* §2 */ },
      "error": "…"   // 可选；有 error 时无 compact
    }
  }
}
```

> `full` 键（全量视图）在 v1 实现里**不落**——`compact` 已不截断（有脚本面的树是少数，
> 见 §4 的 `counts.scriptSteps` 门控）。留此注记以免读侧等一个永远不出现的键。

## 2. `CompactScriptLedger`（= `manifest.datasets[].trees[].scriptLedger`）

**只增可选键**：老 viewer / 老索引读侧按「无此键」降级，不得按「空 = 无脚本」降级。
无脚本面的树**不写** `scriptLedger` 键（而不是写 `declared:false`）。

```jsonc
{
  "declared": true,          // 计划声明了 ≥1 个 intents[].script
  "intents": 1,              // 带 script 的意图数
  "steps": 2,                // 这些意图的步数之和
  "restartIntents": 1,       // after_exhausted === "restart" 的意图数
  "diceGateSteps": 1,        // checkpoint 里有 ≥1 条 field 以 "dice." 开头的条件的步数
  "skillTypeSteps": 2,       // step.then.skill_type 非空的步数
  "pinnedSkillSteps": 0,     // step.then.skill_def_id 非空的步数（re-pinning 信号）
  "tautologicalSteps": 0,    // checkpoint 省略 / []（恒真）
  "restartNoHorizon": [],    // validate #20d：restart 且 intent.horizon?.max == null
                             // （stacked2 三棵树的 restart 意图都带 horizon.max ⇒ 实测为空数组；
                             //  该判据是防御性的，与 validate #20d 同规则）
  "traces": 8,               // 本树读到的 trace 文件数
  "entries": 106,            // 有 entry.script 的决策点数（全部意图求和）
  "events": 201,             // Σ|entry.script.events[]|（缺 events[] 时按单事件计 1）
  "eventTotals": {
    "advance": 2, "restart": 12, "exhausted": 0, "stepMiss": 9, "abort": 0,
    "checkpointFail": 178,          // 全部 checkpoint_fail（含两个策略）
    "checkpointFailFrozen": 83,     // policy === "fallback-to-rules"（游标冻结、交回规则链）
    "checkpointFailSkip": 95        // policy === "skip-step"（同拍滑到下一步）
  },
  "yieldRate": 0.4577,        // §3；events === 0 ⇒ null（**n/a，不报 0**）
  "advanceRestartRate": 0.0697,
  "stepMissRate": 0.0448,
  "perIntent": [
    {
      "id": "burst_ramp_1104",
      "steps": 2,
      "afterExhausted": "restart",   // 缺省缺键 ⇒ "fallback-to-rules"
      "entries": 106, "events": 201,
      "eventTotals": { /* 同 §2 的键 */ },
      "yieldRate": 0.4577, "advanceRestartRate": 0.0697, "stepMissRate": 0.0448,
      "stepRows": [
        {
          "step": 0,
          "id": "burst_payoff",          // 写了才有；无则 null
          "ruleRef": "intent:burst_ramp_1104:script:0",
          "hits": 2, "thenMiss": 26, "availability": 11, "previewFiltered": 15, "disabled": 1,
          "constraint": 0,
          "tautologicalCheckpoint": false,
          "hasDiceGate": false,
          "thenKind": "skill_type",      // "skill_type" | "skill_def_id" | "other"
          "events": { "advance": 2, "stepMiss": 0, "checkpointFail": 95, "abort": 0 }
        }
      ]
    }
  ]
}
```

- `stepRows` 覆盖**全部声明步**（零匹配也列，`hits: 0`），步序升序；trace 里出现过但静态未声明的步序追加在后（`id: null`）。
- `perIntent[].steps` = 静态声明步数；trace-only 意图（旧产物）为 0。
- `thenKind`：`skill_type` = 有 `then.skill_type`；`skill_def_id` = 有 `then.skill_def_id`；否则 `other`（`skill_type` 优先判定）。

## 3. 比率口径（**逐字复刻 REPORT.md §3 的表**，不得自创）

设 `E = events`（决策点级：`Σ|entry.script.events[]|`，无 `events[]` 的条目计 1）。

| 读数 | 公式 | REPORT 对照（stacked2 全批） |
|---|---|---|
| `stepMissRate` | `stepMiss / E` | 15/439 = **3.4%**（参照读数 58.9%） |
| `yieldRate`（让位总量%） | `(stepMiss + checkpointFailFrozen) / E` | (15+196)/439 = **48.1%**（参照读数 72.2%） |
| `advanceRestartRate`（推进量%） | `(advance + restart) / E` | (22+36)/439 = **13.2%**（参照读数 12.8%） |

- `checkpointFailSkip` **不计让位**（设计内滑动：payoff 闸没满 ⇒ 同拍滑到充能步）。
- `exhausted` / `abort` 两个桶**照实计数**，但不进上面三个比率。
- `E === 0` ⇒ 三个比率一律 `null`（渲染 n/a）。
- **全批对照（回归锚点，smoke 必须复现）**：`option-seq-stacked2-20260930` 的三棵树
  合计 `entries 270 / events 439 / advance 22 / restart 36 / exhausted 1 / stepMiss 15 /
  checkpointFailFrozen 196 / checkpointFailSkip 169 / yieldRate 0.481 / advanceRestartRate 0.132 /
  stepMissRate 0.034`；逐树 d0 `106/201/2/12/0/9/83/95`、d1 `83/83/19/0/1/1/62/0`、d7 `81/155/1/24/0/5/51/74`。
- **五臂坐标系的另两条锚点**（lead 在全库产物上实测，与 REPORT.md §3 的臂表逐字一致；
  可用于跨数据集回归）：
  - `option-seq-stacked-20260930`（叠加 v1）：`entries 377 / events 414 / advance 53 /
    restart 0 / exhausted 13 / stepMiss 244 / checkpointFailFrozen 55 / checkpointFailSkip 49 /
    yieldRate 0.722`；
  - `option-seq-skeleton-20260930`（骨架 v2）：`entries 284 / events 309 / advance 40 /
    restart 0 / exhausted 6 / stepMiss 201 / checkpointFailFrozen 35 / checkpointFailSkip 27 /
    yieldRate 0.764`。
  - 两臂的 `pinnedSkillSteps` 均 > 0 而 stacked2 全树为 0 —— 这正是 REPORT §2
    「通道同向 ⇒ 全树零 re-pinning」的机器可见证据。

## 4. 数据面接入

- `build-manifest.mjs` 末尾（与 `pattern-stats-export.ts` 并列）调
  `pnpm exec gnx scripts/plan-tree-viewer/script-ledger-export.ts --manifest <m> --root <root> --out <root>/_viewer/script-ledger.json [--prev …]`，
  然后把 `compact` 合并进每棵树（`tree.scriptLedger`），并在 `manifest.scriptLedger` 落
  `{ ok, file, generatedAt, judgement, trees, computed, reused, skipped, failed, traces }`。
  `ok = error === null && failed === 0`（**不是**「至少一棵脚本树」：整个语料没有脚本面
  是合法情形，此时 `trees = 0` / `ok = true`）。
- `--no-ledger` 跳过（`manifest.scriptLedger.ok = false`）；桥接失败**不阻断**索引（`ok:false` + 原因）。
- `serve.mjs` 保鲜：`script-ledger.json` 缺失 / 判据源文件比产物新 ⇒ 索引过期。
  **判据源文件清单必须与桥接的 `JUDGEMENT_FILES` 逐字一致**（7 个）：
  `src/runtime/plan-oneshot/{game-plan-v2,game-plan-v1,intent-machine,mesh-stats,chain-stats,rule-key}.ts`
  + `scripts/plan-tree-viewer/script-ledger-export.ts` 自身。
- **无脚本面的树不读盘**：`build-manifest.mjs` 的 `summarize()` 落
  `summary.counts.scriptSteps` / `counts.scriptIntents`（0 = 确定没有），桥接据此
  `skipped`（不读 plan、不读 trace）。全库 17 万份 `plan_trace.json`，只有脚本面才读。

## 5. 前端面（`viewer.js` / `viewer.css`）

- **意图卡**：脚本步序列（步序 · `id` · checkpoint 条件 chips（骰闸单列一类）· `then` ·
  `on_step_miss` / `on_checkpoint_fail` · 步级匹配徽章）。
- **意图网节点**：步数 + `restart` 徽章。
- **新章节「脚本台账」**（树详情页，DOM 选择器：`#script-ledger`，class `script-ledger`）：
  逐意图行（entries / advance / restart / step_miss / cpf-frozen / cpf-skip / abort / exhausted /
  三个比率）+ 逐步匹配行 + 口径图例（写明 §3 的分子分母）。
- **树头徽章**：脚本步数 / restart / 让位总量%。
- 静态告警：`restartNoHorizon`（validate #20d）、`pinnedSkillSteps > 0`（re-pinning）、骰闸步数。

### 5.1 冻结的纯函数导出（smoke.mjs 依赖这些名字）

```js
export function scriptLedgerOf(tree)                  // → CompactScriptLedger | null
export function scriptRatesOf(eventTotals)            // → { yieldRate, advanceRestartRate, stepMissRate }（events 缺失/0 ⇒ 三个 null）
export function scriptEventLabelCn(event)             // → "推进" / "循环复位" / "门槛未过" / "步零命中" / "脚本作废" / "脚本耗尽"
export function scriptPolicyLabelCn(policy)           // → "交回规则链（游标冻结）" / "同拍滑到下一步" / "作废本激活" / "跳过当前步"
export function scriptStepChipsOf(step, opts)         // → [{ kind, text, cls, title }]（纯展示描述符，无 DOM）
export function scriptLedgerWarningsOf(intent, ledger) // → [{ code, level, text }]（code: "restart-no-horizon" | "pinned-skill" | "dice-gate" | "tautological-checkpoint"）
```

浏览器侧渲染函数由实现者自定，但 `#script-ledger` / `.script-ledger` 选择器与上表纯函数名冻结。
