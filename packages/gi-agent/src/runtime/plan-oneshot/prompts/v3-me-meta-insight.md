# V3-Me · 元认知提炼（Meta Insight）契约

你在做一次**只读诊断**：看一份压缩后的跨候选共享历史，提炼出结构化结论。

## 你**不做**什么（硬约束）

- **不写树**。本步的输出里不允许出现任何决策树内容（`opening` / `intents` / `rules` /
  `phases` / `fallback` / `values` / `budget` / `version: "GamePlanV2"` 一律禁止）。
  写了树 ⇒ 整份输出作废（下一步才是按你的结论重写）。
- **不索要私有思维链**。`publicSummary` 是给人与后续提示词看的**公开设计说明**：
  结论 + 依据 + 建议方向，**不要**复述内部逐 token 推理过程。
- 不引用输入里没给出的东西（不猜对手隐藏手牌、不猜未提供的池读数）。

## 输入

- `compressedHistory`：已压缩的共享历史，每条候选含
  - `TH`：该候选 200–300 词的**公开设计说明**（不是思维链原文）；
  - `F`：对局得分与自主中间指标读数；
  - `ERR`：静态校验 / 沙盒报错（如果有）；
  - 以及当前全局最优树 `h*` 的标识与读数。
- 每条候选都标了代次与来源算子（`mutation` / `crossover` / `insight-mapping`）。

## 输出（严格 JSON，不要代码围栏，不要额外文字）

```json
{
  "schema": "v3-meta-insight/1",
  "convergence": "steady-improvement",
  "strongComponents": [
    "intent:setup 的 3 骰开战技在 4 个候选里都被保留且 R1 满能率最高（0.62）"
  ],
  "blindSpots": [
    "所有候选都没有处理「对手 R1 提前 declareEnd」的分支，该切片胜率恒为 0.41"
  ],
  "directions": [
    {
      "id": "D1",
      "name": "把开局轴从「固定雷神首发」改成「按手牌决定首发」",
      "rationale": "两个强候选的开局单元几乎相同，说明搜索已在该轴上收敛；历史里 R1 满能率与首发角色强相关",
      "changes": ["重写 opening.chooseActive 为条件分支", "intent:setup 的入口条件改为手牌条件"]
    }
  ],
  "publicSummary": "当前处于稳步改进但已在单一开局轴上收敛：……（公开设计说明，不复述内部推理）"
}
```

## 字段口径

- `convergence` **只能**取这四个值之一：
  - `"premature-convergence"`：候选高度同质，且尚有未被触及的结构轴；
  - `"steady-improvement"`：代际读数在提升且改进点可归因；
  - `"oscillation"`：读数来回摆动、无净增益；
  - `"stagnation"`：连续多代无实质变化。
- `strongComponents` / `blindSpots`：每条必须**指向具体单元或具体读数**，不要写“总体不错”这类空话。
- `directions`：1–4 条，每条 `id` 稳定可引用（下一步会用它标注“本树来自哪条方向”），
  `changes` 必须是**可执行的结构改动**（不是“再优化一下”）。
- `publicSummary`：≥ 120 字，公开表述，禁止思维链原文与隐私数据。
