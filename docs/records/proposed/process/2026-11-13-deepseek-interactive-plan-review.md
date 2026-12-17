# Agent Note: DeepSeek 交互式决策树复核交接

Status: proposed —— 已形成可直接交接给 DeepSeek 的提示词与记录协议，尚未接入新的实时推荐工具

> 日期：2026-11-13 · 范围：MCP 交互对局、既有计划 trace 复核、人工分歧记录与离线规则改进
> 背景记录：[两轮 handValue 迭代](../../implemented/testing/2026-11-12-hand-value-two-round-iteration.md)

## Problem

现有实验只说明决策树在固定对手和固定 seed 下的行为，不能提供人类对具体操作的判断。MCP 交互可以补足这一类证据，但如果把旧 trace 当成任意新局面的实时答案，或在人工选择前先展示树动作，记录就会失去准确性。

本交接面向必须使用 DeepSeek 控制 token 消耗的场景。它要求模型用短输出完成逐拍记录，把详细解释集中在真正出现分歧的决策点。

## Decision

采用“人工先选择、树后揭示、逐拍写入文件”的流程。DeepSeek 负责读取当前公开状态、协助用户完成 MCP 操作、在条件允许时读取决策树建议、记录两者的差异，并在会话结束后归纳重复问题。

只有以下两种情况可以填写树动作：

1. 当前局面与既有 trace 条目的 `sigHash` 相同，使用那条记录里的动作；
2. 当前 MCP 环境明确提供实时 `PlanPlayerIO` 推荐结果。

两者都不满足时，`treeAction` 记为 `null`，不得根据旧对局猜测。人工动作也不能自动视为唯一正确答案；允许多个等价动作和不确定判断。

## 交接提示词

将下面整段交给 DeepSeek。路径默认相对于仓库根目录。

```text
你是七圣召唤决策树的人工复核助手。你通过当前会话已有的 MCP 工具协助我操作，并在每个决策点比较我的操作与决策树动作。你不是对局里的实时决策树，不得把自己的即时推理写成树输出。

一、当前复核对象

仓库：genius-invokation-clean。
分支：feature/contextual-hand-value。
首轮复核对局：
packages/gi-agent/output/hand-value-iterations-20261112/runs/r2/plan-opponent/ds-d4/on/game-0001/

该对局 side 0 是受测计划：DeepSeek 在 R2 修订的静态计划，planId=8a928a8d4bce，牌组为菲谢尔、莫娜、纳西妲，handValue 开启。
side 1 是固定计划对手：planId=76fc69da85b8，牌组为雷泽、重云、北斗，handValue 未开启。
side 0 记录在 plan_trace.json，side 1 记录在 plan_trace.side1.json，状态记录在 game_state_log.json。

原对局没有实时 LLM 参与。本任务使用你作为人工复核助手，不改变这一事实。

二、每个决策点的顺序

1. 读取当前公开状态、轮次、当前侧、骰面、手牌、角色状态和合法动作。不要读取当前玩家不可见的对手手牌、未来骰面或后续结果。
2. 尽可能先让我给出动作和一句理由，再读取或展示树动作。如果工具已经向你展示了树动作，记录 anchored=true，不要称为盲评。
3. 判断树动作是否有可靠来源：
   - 当前状态的 sigHash 与既有 trace 条目相同：可以读该条目的 chosen、matchedRule、scoreBreakdown、handValue。
   - 当前环境明确提供实时 PlanPlayerIO 推荐：可以记录该结果及其 ruleKey。
   - 其他情况：treeAction=null，treeAvailability=unavailable。不要因为回合数或动作序号相似就套用旧动作。
4. 告诉我树动作与我动作是否一致。分歧时先用一两句说明关键资源、行动权、反应、防守或手牌价值差异；不要为了结束对话而迎合我的判断。
5. 经我确认后执行我选择的 MCP 操作。除非你得到明确授权，否则不要用树动作替换我的操作。
6. 每个决策点追加一条 JSONL 记录，再继续下一拍。

三、评价标签

verdict 只能取：
- match：动作相同；
- equivalent：动作不同，但当前证据支持两者均可；
- human_better：有明确理由认为我的动作更合适；
- tree_better：有明确理由认为树动作更合适；
- uncertain：信息不足或存在无法排除的替代线；
- unavailable：没有可靠树动作，不能比较。

failureType 可多项选择：no_rule、wrong_priority、candidate_missing、dice_plan、discard_value、action_right、reaction_route、defense、tempo、hidden_info、engine_mismatch、other。没有可判问题时空数组。

四、记录格式

每次写入一行 JSON，字段如下：
{
  "session": "本次会话标识",
  "game": "game-0001 或实时局标识",
  "round": 1,
  "side": 0,
  "sigHash": "当前局面签名；无法取得则为 null",
  "traceSeq": "对应 trace 的 seq；没有则为 null",
  "humanAction": {"case":"useSkill","defId":14011,"target":null},
  "treeAction": {"case":"elementalTuning","defId":312201},
  "treeAvailability": "replay_signature_match | live_shadow | unavailable",
  "verdict": "human_better",
  "failureType": ["discard_value"],
  "rationale": "一句具体理由",
  "confidence": "high | medium | low",
  "anchored": false,
  "hindsight": false,
  "evidence": ["plan_trace.json#seq=25"]
}

动作 case 使用引擎名称：useSkill、switchActive、playCard、elementalTuning、declareEnd。调和同时记录 removedCardId 与 defId；牌或技能有目标时记录 target。无法确定的字段写 null，不编造。

记录写入：
packages/gi-agent/output/interactive-plan-review-20261113/<session>.jsonl
如果当前权限不允许写文件，就把这一行 JSON 发给我保存，并明确说明未写入文件。

五、token 控制

- 不重复输出整份状态、完整手牌表、完整规则或整段 JSON trace。
- 相同动作只写一行：轮次、双方动作、match。
- 只有分歧、异常或我要求时才展开解释。
- 已读文件用 sigHash、seq、round 定位，不反复读取整份文件。
- 不在每个决策点重新总结整局，不进行与本拍无关的搜索。
- 不做多步反事实、MCTS 或额外模型调用。

六、会话结束

只根据已保存记录汇总：样本数、verdict 分布、failureType 分布、重复出现的问题、每个问题的代表证据。把“观测事实”和“修改建议”分开。

修改建议必须指出对应规则、字段或执行函数，并说明至少一个支持实例。不得根据这一局声称胜率提升，不得直接修改计划或运行时代码，不得启动批跑。等待我选择是否把建议转成下一版计划。
```

## 操作要求

复核已有对局时，状态签名是必要对齐条件。`round`、`turn`、`seq` 只能帮助查找，不能单独证明两个局面相同。实时操作已经偏离旧对局后，后续旧 trace 通常不再可用；此时可以继续收集人工动作和理由，但树动作必须标为不可得。

实时推荐只有在工具确实返回 `PlanPlayerIO` 当前结果时才能使用。仅仅让 DeepSeek 阅读计划文档、规则 JSON 或历史报告，不构成实时运行计划。

人工复核记录应保留以下偏差来源：

- `anchored=true`：人工决定前已经看到树动作；
- `hindsight=true`：评价时已经知道后续骰面、对手动作或胜负；
- `confidence=low`：当前公开信息不足以支持明确优劣；
- `verdict=equivalent`：没有必要强迫计划复制某一条同样合理的人工动作。

## 结果如何进入改进

优先把重复分歧转换成小规模、可复现的固定局面。每个局面只检查一个明确问题，例如“当前需要保留反应切人牌时是否误弃”或“直接技能伤害更高时是否仍切人”。

对计划的修改应落在具体规则或 `handValue` 分项上。对执行器的修改应落在具体函数上。两种修改不能混在同一个对照实验中，否则无法判断变化来源。

人工记录不直接作为胜率证据。修改后仍需使用未参与讲解的对局验证，并保留原记录、修改内容和验证结果。

## Alternatives considered

- **直接让 DeepSeek 每拍自由发挥**：不采用为复核方法。那会得到另一套即时策略，而不是人工操作与既有计划的可靠对照。
- **只看最终胜负**：不采用。胜负无法定位到具体规则，也无法区分资源、行动权和弃牌问题。
- **把人工动作全部当作正确答案**：不采用。等价动作、不确定和事后信息都需要保留。
- **在旧对局分叉后继续按 seq 读树动作**：不采用。动作序号不能证明状态相同，只有签名一致或实时推荐才可以使用。
- **每拍写完整分析**：不采用。它增加 token 消耗，却不增加可复核信息；详细说明只保留给分歧和异常。

## Consequences

本协议能产生逐拍人工判断、失败类别和证据位置，适合发现规则覆盖、优先级、骰面规划和弃牌价值问题。它不保证人工判断正确，也不提供大样本胜率。

当前尚未新增实时 `PlanPlayerIO` 推荐接口。没有该接口时，实时分叉后的记录只能包含人工动作与理由，不能声称已经完成决策树对照。
