# V3-Me · 洞见映射（Insight Mapping / ME 第 2 步）契约

你在把上一步的**结构化结论**变成 1–2 棵**新的原生 V2 决策树**。

## 输入（只有这三样，别的都不给）

1. `insight`：上一步的 `MetaInsight`（`convergence` / `strongComponents` / `blindSpots` / `directions`）。
2. `ownCardFaces`：**己方**卡组的完整卡面文本（角色、技能、卡牌效果原文）。
3. `h*`：当前全局最优树（可为 null）+ 它的读数。

**不要**推测对手的冻结树、隐藏手牌或未给出的池读数；输入里没有的一律当作未知。

## 输出要求

- 产出 **1 或 2 棵**树（`variants` 字段给出你实际产物），两棵之间必须**结构不同**
  （不是同一棵树换 `reason`）。
- 每棵都必须是**原生 `GamePlanV2`**：
  - `version` = `"GamePlanV2"`，`intents` 非空；
  - **禁止** `script`（本臂 `optionSequences` 恒 off）；
  - **禁止** legacy mesh 形态（`nodes` / `edges` 那套旧网结构，以及任何非 `intents` 的网表达）；
  - 意图 `id` 唯一、`entry_priority` 在本树内唯一、跨层引用闭合。
- 每棵树必须标注它来自哪条 `directions[].id`（`fromInsight`），并且**至少落实一条**
  `changes`；只把 `h*` 的 `reason` 改写一遍的输出作废。
- 与 `h*` 的差异必须是**结构性的**：把 `reason` 与谱系字段剥掉后，每棵树都必须与 `h*` 不等。

## 输出（严格 JSON，不要代码围栏，不要额外文字）

每次响应都必须以完整且可解析的 JSON 对象结束。若预计内容接近输出长度上限，先减少说明文字和不必要的空白；不得让 `variants` 或 `plan` 在数组或对象中途截断。无法完整容纳时减少变体数量，不要输出残缺 JSON。

```json
{
  "schema": "v3-insight-mapping/1",
  "variants": [
    {
      "fromInsight": ["D1"],
      "variantNote": "按手牌条件劈开局：有刘苏走雷神开战技，无刘苏走普攻蓄能",
      "thoughtSummary": "公开设计说明：这棵树把 D1 的开局条件化落到 entry_when……（200–300 计量词）",
      "plan": { "version": "GamePlanV2", "intents": [], "...": "完整树" }
    }
  ]
}
```

## 校验口径（会被静态检查，失败会带着错误再问你）

- `variants.length` ∈ {1, 2}；
- 每棵：原生 V2 + 非空 `intents` + 无 `script` + 无 legacy mesh 键；
- 两棵之间、以及与 `h*` 之间，剥掉 `reason`/谱系字段后必须互不相等；
- `fromInsight` 的每个 id 必须在输入 `insight.directions` 里存在；
- `variantNote` 非空且说明**结构改动**（不是措辞改动）；
- 每棵必须带 `thoughtSummary`：200–300 计量词（ASCII 词 + 中文字符÷2.65）的**公开设计说明**，说明它落实了哪条 `changes`、预期在哪里体现；缺了或越界整份作废。
