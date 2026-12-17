# Agent Note: mimo-v2.6-flash 余额 402 阻塞 r4 与缺失单元的受控恢复

Status: implemented — r4 的 6 个 mimo 单元因 HTTP 402 失败，充值后按 missing-only 恢复包补齐到 40/40；恢复预算只改 evolve 轮次，未改赛程、种子与座次配对

## Problem

r4 在默认 `reflectTurns: 10` 下只通过 30/40；恢复 pass 先补 4 个 minimax 单元（0/1/2/5）到 34/40，余下 6 个全部属于 mimo-v2.6-flash（v4.0/1、3、4、5、6、7），每个都在第 1 轮就以 `LLM API 402` 结束。

失败形态是外部账户状态，不是轮次、协议或质量门：

- 日志 `reflect failed (agentic): LLM 调用失败（第 1 轮）：LLM API 402`，body `{"error":{"code":"402","message":"Insufficient account balance","type":"insufficient_balance"}}`；
- 独立探测（不重试、`max_tokens=1`、key 不回显）同一端点返回 HTTP 402、同一 body；
- 单元 harness 证据 `turns=1`、`terminatedBy=failed`、`planWritten=false`、`salvage=false` —— 与轮次耗尽（`turn_cap`）形态不同。

阻塞状态：合成 `generation|r4` failure 存在（整代 incomplete），`DRIVER-STOP = evolve r4 command failed`（09:16:07 由正常 pass 结束时写入），恢复 loop 在 pass 4 中已手动终止，无 orchestrator 残留、无 state 锁。这与 2026-11-07 的 MiniMax 402 同类：需要账户充值，重试无效。

这同时暴露了「代际生成」与「代际对局」之间的一处硬边界：r4 battle（1,880 批 / 7,520 局）与 H 必须等 40 份 `portfolio.r4.json` 齐备并冻结之后才能开始，6 个单元缺失即整代卡住，而不是少跑几格。

## Decision

- 不重试、不放宽硬门：等账户恢复后再续跑。硬门（final / admissible / scopeComplete / planWritten，拒绝 salvage）、`attempts = 2`、seed / 温度 / 证据 / 卡组 / 赛程全部不变；已通过的 34 个单元与 r0–r3 全部产物不动；阻塞当时 H 尚未访问（`accesses = []`）。
- 续跑是单实例幂等：先确认无 orchestrator 与 state 锁，再用 sidecar 恢复包（`rounds = [1,2,3,4]`、`missing-only`、12 轮 + 正式门反馈 + 结束前提示）只补缺失单元；已 done 的单元 `isDone` 早退，所有 battle 不重跑。
- 补齐后按既有方式备份 state、只清合成 `generation|r4`，再恢复 driver → battle r4（1,880 批 / 7,520 局，V4 池）→ 全项核验 → r4 冻结。
- 恢复预算的口径固定下来：恢复只作用于 evolve（plan 生成）阶段的未完成单元，默认各代仍从 `reflectTurns` 起跑。因此恢复不改变 V_r / H 的种子分配、赛程与座次配对结构，差异只在 plan 生成预算；含恢复单元的读数须按「包含恢复单元、未做预算校正」报告。

## 核验

- r4 达到 40/40：`FREEZE-r4-20261108T162356.json` 的 `units` 逐条列出 40 份 `portfolio.r4.json` 的路径、sha256 与字节数；r4 battle 核验 1,880 批 / 7,520 局 / 唯一 seed 7,520 / `missingCells 0` / 11 项 issue 全 0。冻结记录的 `h` 为 `{accessed: false, consumed: false}`。
- 恢复单元归属：r4 的 10 个恢复单元 = minimax 0/1/2/5（早前恢复 pass，见 `MIMO-BLOCKER-20261108.md`，其中记录 r4 = 34/40）+ mimo 1/3/4/5/6/7（本次，`recovery/r4-recovery-units-20261108.json` 记录这 6 个单元的 `turns = 12`、`terminatedBy`、`totalAttempts`）；r1 8（mimo 5/7、minimax 0/2/3/4/6/7）、r2 7（minimax 2/3/4/5/7、glm 5、mimo 7）、r3 7（minimax 2/4/5/6/7、deepseek 7、glm 2），合计 32 个单元用 12 轮。
- 恢复通道的代码边界：`ReflectTurnsRecovery.rounds` 为显式代际数组，旧单值 `round` 归一化为 `[round]`；`rounds` 必须非空、整数、在 `1..rounds` 内、无重复，越界或重复即 fail-fast；`reflectRecoveryTurnsOf(recovery, round)` 只在 `rounds` 含该代时返回轮次，否则走 `config.reflectTurns`。
- state：author 440 / evolve 160 / battle 9,080 = 9,680 个 done 键，`failures` 为空（合成 `generation|r4` 已清理）。

## Alternatives considered

- 把 6 个 mimo 单元按 missing 封账、r4 判 34/40 继续跑 battle：r4 的 40 名选手缺 6 名会让 V4 池的跨模型格大面积缺位，等值于放弃整代，排除。
- 放宽硬门或允许 salvage，让模型「交个计划就算通过」：硬门是 portfolio 可采信的唯一边界，放宽后 40 份计划的判定口径不再一致，排除。
- 用其它模型顶替 mimo 补齐 40 格：模型名册是预注册变量，换模型等于换实验，排除。
- 按结果挑选补跑（只补看起来会成功的单元）：会让缺失机制与结果相关，排除；恢复范围是「全部未 done 单元」。
- 把 12 轮预算推广到所有代际的所有单元：已 done 的单元会被重跑，且把本可对齐的默认预算改成不可比的混合预算，排除。
- 在余额未恢复时反复重试等待：402 是账户状态而非瞬时错误，重试只消耗机时并污染 attempt 计数，排除。

## Consequences

r1–r4 共 32 个单元（r1 8、r2 7、r3 7、r4 10）的 plan 生成预算与默认 10 轮不同，环内与 H 的全量统计都包含它们。任何引用本批读数的报告必须同时声明「包含恢复单元、未做预算校正或公平性敏感性分析」，不得据此声称无 confounding 的跨模型强度比较。

「恢复不改配对结构」成为可引用的现行规则：座次仍按 `seatPairs` 同 seed 成对、先后手分配按原配置，赛程与 V_r / H 种子不变，差异只在 plan 生成预算；规则写进 [锦标赛与评级](../../../contracts/tournament-rating.md)，两个受控旗标的行为见 [gi-agent CLI 契约](../../../contracts/gi-agent-cli.md)。

402 一类外部阻塞与质量失败在产物里可区分（`terminatedBy=failed` + `planWritten=false` + `salvage=false` + `turns=1` 对 `turn_cap`），因此恢复决策可以不看结果、只看失败形态；这也是恢复范围能保持「missing-only 且不挑选」的前提。

证据留在 `output/tournament-v40-flash-r4-20261105/`：`MIMO-BLOCKER-20261108.md`（失败形态与独立探测）、`CONFIG-CHANGE-r2-r4-recovery.json`（恢复范围从 r1 扩到 r2–r4 的批准与语义）、`CONFIG-CHANGE-r3-recovery-enable.json` / `CONFIG-CHANGE-r4-recovery-enable.json`、`RECOVERY-reflect-turns.json`、`recovery/r3-recovery-units-20261108.json` 与 `recovery/r4-recovery-units-20261108.json`、`FREEZE-r4-20261108T162356.json`。
