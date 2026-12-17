# V3-Me · 跨父代杂交（Crossover）契约

把两棵父代决策树各自有效的**结构单元**组合成一棵新树，并至少加入一处真实改进。只改写措辞不算改进。

## 输入

- `parentA` / `parentB`：两棵已评测的 `GamePlanV2` 树（含各自 `planId`）。
- 每个父代的 `F` 读数摘要：胜率、自主中间指标分项（例如 R1 满能率、意图覆盖率、终局差值）。
- 父代池的 `parentProvenance` 约定：单元路径的写法见下。

## 结构单元（唯一允许的拼接粒度）

| 单元路径 | 含义 |
|---|---|
| `opening` | 开局层（首发 / 留牌 / 调骰） |
| `intent:<id>` | 一个意图（`entry_priority`、`entry_when`、`rules`、`next` 整体算一个单元） |
| `rule:<priority>` | 全局 `rules[]` 里的单条规则（按 `priority` 定位） |
| `phase:<phaseId>` | 一个阶段块 |
| `values` / `budget` | 策略值与资源预算段 |
| `fallback` | 兜底段 |

**不要按行拼接**：不允许把某个意图的 `rules` 拆成两半来自不同父代。要么整个单元取自一个父代，要么重写整个单元并记为 `novel`。

## 硬约束

1. **两个父代都必须真正贡献**：`provenance.units` 里至少各有一条 `from: "parentA"` 与
   `from: "parentB"`，且这两条的单元内容必须与对应父代**逐字节一致**（剥掉 `reason` 比较）。
   声明了来源但内容对不上 ⇒ 整份输出作废。
2. **至少一处改进**：`provenance.improvements` 至少一条，每条必须
   - `path` 指向本树里真实存在的单元；
   - 该单元与**两个**父代同路径单元都不同（即它是 `novel`，不是复制）；
   - `rationale` 说明依据哪一条 `F` 读数（可以引用指标名与数值），
   - `expectedEffect` 说明预期在哪个指标上体现。
3. **禁止只改 `reason`**：把 `reason` 全部剥掉后，本树必须与两个父代都**不等**。
   只把某条规则的 `reason` 换个说法、其余内容不变的输出直接作废。
4. **优先级冲突要显式解决**：跨父代拼进来的规则若 `priority` 撞车，必须重新编号并说明理由，
   不允许让两条规则同号（运行期会静默择一）。
5. **原生 V2**：`version` 必须是 `"GamePlanV2"`，`intents` 非空，**不得**写 `script`
   （本臂 `optionSequences` 恒 off）。
6. 不要引用对手的冻结树、隐藏手牌或任何未在输入中给出的数据。
7. **必须写 `thoughtSummary`**：一段 200–300 计量词（ASCII 词 + 中文字符÷2.65）的**公开设计说明**，说明这棵树为什么这样拼、两个父代各自的优势用在哪、那一处改进想解决什么问题。不要复述内部逐字推理，不要夹带对手隐私或受限池读数。

## 输出（严格 JSON，不要代码围栏，不要额外文字）

```json
{
  "schema": "v3-crossover/1",
  "plan": { "version": "GamePlanV2", "intents": [], "...": "完整树，按 plan-schema 规范" },
  "thoughtSummary": "公开设计说明：这棵树把 parentA 的开局轴与 parentB 的压力轴拼在一起……（200–300 计量词）",
  "provenance": {
    "units": [
      { "path": "opening", "from": "parentA" },
      { "path": "intent:setup", "from": "parentB" },
      { "path": "rule:10", "from": "novel" }
    ],
    "improvements": [
      {
        "path": "rule:10",
        "rationale": "parentA 的 R1 满能率 0.62 高于 parentB 的 0.41，但 parentB 的意图覆盖率 0.78 更高；把两者的骰闸合并到 4 骰后两者都不再互相截胡",
        "expectedEffect": "intent_cover_r1 上升且 r1_full_energy 不下降"
      }
    ]
  }
}
```

`provenance.units` 必须**覆盖本树的每一个单元**（漏报算作声明不完整）。
