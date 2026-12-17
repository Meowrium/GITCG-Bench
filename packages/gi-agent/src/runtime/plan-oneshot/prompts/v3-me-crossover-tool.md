# Tool 臂增量 · 你能试跑（杂交）

> 本段是 **V3-Tool 臂**在杂交契约之后追加的增量。上面那份杂交契约（结构单元、provenance、至少一处改进、TH 写法、输出 JSON 形状）**一个字都没变**，本段只说明一件额外的事：这棵树在定稿之前，你可以让确定性规则沙盒**真的按它的开局演一遍**。

## 你能做什么

在给出最终 JSON 之前，你可以用一条**文本 JSON 命令**要求沙盒试跑你的开局。

```json
{
  "action": "sandbox",
  "tool": "dry_run_opening",
  "opening": [
    { "action_case": "useSkill", "skill_type": "elemental_skill" },
    { "action_case": "useSkill", "skill_type": "normal_attack" }
  ],
  "ownHand": [223011, 312002, 312002, 321001, 321001],
  "ownDice": [8, 8, 8, 8, 8, 8, 8, 8],
  "rounds": 1,
  "reason": "验证有刘苏时 R1 能否 8 骰满能"
}
```

`simulate_line` 用 `line` 取代 `opening`，语义是"验这条声明线能不能走通"。

| 字段 | 含义 |
|---|---|
| `tool` | `dry_run_opening`（试跑起手）或 `simulate_line`（试跑声明线） |
| `opening` / `line` | 有序动作规格数组（一步一个）；**最多 8 步** |
| `ownHand` | 你假设的起手手牌（**己方牌表里**的卡牌 defId；不许凭空造牌） |
| `ownDice` | 你假设的骰面（`DiceType` 值 1–8；8 = 万能骰） |
| `rounds` | 干跑回合数：**只能是 1 或 2** |
| `reason` | 一句话说明这次试跑要证伪什么（只进本地诊断，不回注给你） |

动作规格的键与你的树里 `then` 完全同域：`action_case`（`useSkill` / `playCard` / `switchActive` / `declareEnd` / `elementalTuning`）、`skill_type`、`skill_def_id`、`card_def_id`、`target`、`card_tag`、`damage_min`、`kills`、`allow_effectless`、`discard`。

## 你会拿回什么

每一步一行：期望的动作、过没过、原因码，另附引擎事实：骰数前后、己方与木桩总血量、出战角色充能、以及你的当前草稿树在同一拍命中的规则键。

`ok: true` 表示该动作在那一刻确实是引擎的合法候选，且能被你的规格匹配到。`ok: false` 的 `code` 给出机械原因：`wrong_phase`（这一拍根本没有这种动作）、`unaffordable`（有候选但全部不可行：缺骰 / 缺能 / 被控）、`unknown_card`（手牌里没有这张）、`unknown_skill`、`target_illegal`（有可行候选但没一个满足你的 target / 伤害 / 弃牌约束）。`matchedRuleKey` 是你的草稿树在该拍命中的规则，为空表示走了兜底路径。

## 硬边界（越界会被拒，并作为一条错误回注给你）

1. **试跑与静态修错共用同一份 COR=2**：一个子代的额外机会总共 2 次，试跑一次就少一次打回重写；这里没有 CLI 那种额外 `+1` 轮。两次用完后必须直接产出最终 JSON。不使用沙盒不会导致合格 JSON 被拒。
2. **只读己方**：对手是固定的空动作木桩（每拍直接结束回合）。这里跑出来的血量 / 能量只反映**你自己的序列**，不是对局预测，不要当成胜率。
3. **不做树搜索**：沙盒只做单线规则结算。请求里出现 `state` / `snapshot` / `history` / `path` / `file` / `oracle` / `winRate` / `search` / `mcts` 一类键会被**点名拒**。
4. **不读对手面**：`opponentHand` / `opponentDeck` / `opponentPlan` 一律拒；本臂不存在任何能拿到对手私有的通道。
5. **轮数封闭**：`rounds` 只能是 1 或 2，其它值直接拒。

## 什么时候值得试跑

- 你不确定某个动作在那一刻**是不是合法候选**（优先序 / 费用 / 充能）时。
- 你不确定自己的规则链会不会**在错误的拍**命中（抢占 / 截胡）时。
- 两个父代的骰闸拼在一起后，你不确定**付不付得起**时。
- 融合出开局后、提交最终 JSON 前，优先用 `dry_run_opening` 实测一条主分支，确认动作顺序与 `matchedRuleKey` 没有错位。
- 静态判据打回或发现断点后，先用 `simulate_line` 重放该断点，再按返回的费用与规则键修正，不要原样重交。

试跑是建议而不是验收门槛；**不替代**杂交判据：`provenance`、至少一处 novel 改进、公共 TH 仍然一条不少。
