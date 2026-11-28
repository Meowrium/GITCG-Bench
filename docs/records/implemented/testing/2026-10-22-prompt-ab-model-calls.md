# Agent Note: 提示词 A/B 的模型调用参数与失败归因

Status: implemented —— 参数口径固化在本文与产物目录；三处代码修复另见提交 2f66fe3b、4d519eba、cd978b8b

## Problem

2026-10-22 至 10-23 的提示词 A/B 用了五个供应商的模型：deepseek-flash、qwen3.8-flash、glm-5.3-flash、mimo-v2.6-flash、minimax-m3.1-flash。这些调用的参数分散在三处：每次运行的 `plan.*.log` 第一行、批量调用脚本、以及计划 JSON 的 `sampling` 字段。前两处所在的 `packages/gi-agent/output/` 被 `.gitignore` 整体忽略，第三处只记温度、种子与思考强度。

由此产生两个后果。第一，同一模型在不同轮次的结果差异无法在仓库内复核：qwen 与 minimax 先全部失败、换成 `.env` 的供应商上限后全部成功，这个因果只能靠当时在场的记录，产物目录外的读者无从判断。第二，失败轮次没有计划文件，`sampling` 不存在，连思考开关都只能从被忽略的日志里读。

## Decision

调用参数以每次 `.log` 第一行的命令行为准，本文固化每家的配置、逐次结果与三种失败类型；逐次台账的另一份抄本放在 `packages/gi-agent/output/plan-oneshot/_prompt-ab-20261022/RESULT.md` 的「模型调用台账」一节。

固定项：牌组 `ATCQ4x0OGECw…`，镜像对手，`--game-version v4.8.0`，`--repair 1`，`--seed 0`，温度取 CLI 默认 0.2。

| 供应商 | 模型 | 思考 | 思考强度 | 流式 | 输出上限 |
|---|---|---|---|---|---|
| DeepSeek | deepseek-flash | 默认（未传开关） | — | 否 | `.env` 的 384000 |
| 通义 | qwen3.8-flash | 补跑时关闭 | — | 是 | 补跑 128000；中途几轮 32768 |
| 智谱 | glm-5.3-flash | 开启 | max | 是 | 65536 |
| 小米 | mimo-v2.6-flash | 开启 | — | 是 | 32768 |
| MiniMax | minimax-m3.1-flash | 开启 | — | 是 | 补跑 204800；中途几轮 32768 |

失败分三类。截断类：qwen 与 minimax 开启思考时把推理写进正文，12 万至 14 万字符后到达 32768 上限，JSON 尚未开始；判定依据是草稿结尾停在半句、校验问题只有「output is not valid JSON」。校验类：mimo 旧组两次都是模型自身写错 schema（编号加引号、`anyOf` 用法错误、`scoreWeights` 出现未知键），与上限无关，失败草稿仍保留在 `plan.*.json.drafts.jsonl`。超时类：首轮并行波用 15 分钟的单次调用上限，qwen 与 minimax 在 30 分钟处被外层 `timeout` 结束，日志副本留在 `_failed/`。

## Alternatives considered

考虑过让 `RESULT.md` 与逐次日志随仓库走：`output/` 被整体忽略，放宽忽略规则会把每个实验的上百个中间文件带进仓库，收益不够，放弃。

考虑过只依赖计划 JSON 的 `sampling` 字段：该字段只有温度、种子与思考强度，没有流式开关与输出上限，而这两项正是本轮失败的直接原因，放弃。

考虑过把逐次台账并进《能力差距排查》记录：那份记录的主题是代码与配置缺陷，逐次调用属于实验配置，混写会让两边都难查；改为独立成篇并互相链接。

## Consequences

逐次台账仍留在被忽略的产物目录，仓库内只有汇总口径；复核单次调用要回到生成它的那台机器。

`--stream` 不写入任何产物，`--thinking-effort` 只有产出的计划才有 `sampling.reasoningEffort`；失败轮次的思考开关与上限只能从日志读，运行摘要里没有这两项。

三处修复的回归样例来自本次实验。更换供应商上限后，历史样本里的截断失败不再可复现，只能作为配置差异记录，不能当作模型能力结论。

《能力差距排查》记录见 [能力差距排查：引擎、卡牌数据与 LLM 管线](./2026-10-23-capability-gap-audit.md)，其中「模型矩阵只统计已有语料」一节与本篇的模型配置互为补充。
