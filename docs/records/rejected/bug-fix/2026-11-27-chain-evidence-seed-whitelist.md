# Agent Note: r0 对 r1 链批的证据种子白名单冲突

Status: rejected —— 向 E_r 追加 V_r 链批会破坏同代独立性和种子池隔离，审核否决

> 性质：被否决方案的原始调查与决策记录，不代表现行修复方向。实际采用的隔离修复见 [当代对手证据隔离](../../implemented/bug-fix/2026-11-27-evidence-future-opponent-isolation.md)。调查对象为 NeSy-FM V2 主实验 `output/nesy-fm-v2-turn8-main-r2-20261126/`。源码冻结提交为 `59e9fe31aadac163868a2cd661f50954aa63f25a`；MiMo deck 2 另有 turn6 产物复用记录，与本文的链批证据问题无关。

## Review outcome

审核否决本文提出的 `C_r(X,di)` 补充白名单，理由有三点：链批是否已生成取决于 API 返回和调度先后，放行会使同代各单元的证据集合不可复现；第 r 代反思只能读取 E_r，不能读取当代评级池 V_r；现有 P0 机制已经提供 `excludeFutureOpponents`，旧 reflect 路径只是漏传该开关。

批准的替代修复是在启用 seedPools 时强制 `excludeFutureOpponents: true`，不修改种子池访问契约、历史种子文件或已完成的链批。`tournament-archive.ts` 的链批保留说明只是防止旧产物被过早删除，不构成当代反思读取当代链批的许可。

以下正文保留被否决方案的调查与原文，供审计时对照，不得作为实施依据。

## Problem

r1 在 `deepseek-flash/v4.0/3/r1` 的证据生成阶段停止，错误为：

```text
evidence：0:1 的 game seed 31581012 不在当轮证据池 E1 的显式清单中；
证据对局必须来自 E_r（V 转 E 的同一批 raw seed），禁止混入其它代/其它池的种子
```

`31581012` 对应的对局真实存在，不是文件丢失，也不是 r0 对局不足。它属于以下已完成的链批：

```text
output/nesy-fm-v2-turn8-main-r2-20261126/battles/
  deepseek-flash@r1__vs__deepseek-flash@r0/v4.0/0-vs-3/
  seeds = 31581012..31581015
```

当前种子文件中，E1 与 V0 相同，原始种子为 `30581000..30582519`；`31581012..31581015` 属于 V1。证据校验只接受 E1 的显式清单，因此拒绝了这条链批。

## Decision

**r0 对 r1 的链批必须允许进入 r1 的证据集合。不能通过排除 r1 对手来修复。**

[tournament-archive.ts](../../../../packages/gi-agent/scripts/ops/tournament-archive.ts) 已明确记录双向消费关系：链批 `X@r__vs__X@(r-1)` 的 plan 侧供第 r+1 代反思，opponent 侧的第 r-1 代视角供第 r 代反思。[tournament-schedule.ts](../../../../packages/gi-agent/scripts/ops/tournament-schedule.ts) 也把这些链批列为正式赛程。证据收集与归档规则的原意一致，当前冲突位于种子白名单。

对第 r 代、模型 X、卡组 di 的反思单元，允许的原始种子应分为两部分：

1. 基础证据池 `E_r = V_{r-1}` 的显式清单。
2. 当前代正式链批补充集合 `C_r(X,di)`：第 r 代赛程中，X@r 持任一卡组对 X@(r-1) 持 di 的批次，从 V_r 按既有批 key 规则分配的种子。只允许与该反思单元坐标完全对应的链批，不允许并入整个 V_r。

因此，E_r 配置文件中的基础清单仍可保持 `E_r = V_{r-1}`，但实际证据读取范围是基础清单与 `C_r(X,di)` 的并集。链批种子同时服务于第 r 代评级和第 r 代 opponent 侧证据，这是需要明确写入契约的例外；[seed-pools.md](../../../contracts/seed-pools.md) 当前“每个池只有唯一消费者”和“reflect 不能读 V”的文字没有覆盖这一例外，必须同步修订。

## 现场证据

DeepSeek 第 3 套卡组的 r0 对局完整，且所有原始种子都属于 E1：

| 对手卡组 | 已完成批数 | 已完成局数 | 不在 E1 的种子数 |
|---|---:|---:|---:|
| deck 0 | 10 | 40 | 0 |
| deck 1 | 10 | 40 | 0 |
| deck 2 | 10 | 40 | 0 |
| deck 3 | 8 | 32 | 0 |

异常链批的 `summary.side1.json` 含有 `31581012..31581015`。它是 r0 侧 deck 3 对 r1 侧 deck 0 的合法视角，按本文决定应进入 E1，而不是被删除或排除。

事故发生时，r0 已完成 380 批；r1 已完成 10 批，累计 390 批。以下三个 r1 反思单元在停止前已经完成：

```text
evolve|deepseek-flash|v4.0|0|r1
evolve|deepseek-flash|v4.0|2|r1
evolve|qwen3.8-flash|v4.0|1|r1
```

这些单元完成时，相关链批可能尚未全部生成。恢复前必须读取其证据指纹和来源目录，确认它们实际使用了哪些对局；不能仅凭 `state.done` 认定证据集合与修复后一致。

## 根因

[tournament-evidence.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.ts) 的 `evidenceBatchCoordinateOf` 只要求本方视角属于第 r-1 代，对手代次可以不等于本方代次。这正好支持 r0 对 r1 的链批，本文不改变该行为。

[model-tournament.ts](../../../../packages/gi-agent/scripts/ops/model-tournament.ts) 的 `evolveProducer` 调用 `buildEvidenceGroups` 时，只把 `reflectEvidenceSeedsOf(seedPools,r).rawSeeds` 作为 `expectedSeeds`。该清单只包含 `V_{r-1}`，没有包含当前代链批从 V_r 获得的种子。随后，`buildEvidenceGroups` 对每条已合法收集的链批逐局检查 `expectedSeeds`，于是产生本文错误。

[seed-pools.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/seed-pools.ts) 和 [seed-pools.md](../../../contracts/seed-pools.md) 把 E_r 描述为仅由 `V_{r-1}` 转换而来，也没有描述当前代链批的双向证据用途。代码注释、归档规则和种子契约因此不一致。

## 修复要求

### 链批白名单

`evolveProducer` 应根据正式赛程和既有种子分配函数计算 `C_r(X,di)`，不得通过扫描目录猜测链批归属。批 key、每批局数、V_r 切片顺序必须与 `battleBatchSeedsOf` 使用的规则一致，确保反思白名单与实际对局使用同一份种子分配结果。

`buildEvidenceGroups` 需要区分基础 E_r 清单与当前代链批补充清单。对补充清单中的每一批，至少核对以下坐标：

- 模型、环境、卡组索引和 plan/opponent 方向与当前反思单元一致；
- planRound = r 且 opponentRound = r-1，`isChain = true`；
- 批次属于正式赛程，且已标记完成；
- summary 的 poolId 为 V_r，逐局种子与该批从 V_r 分配的显式清单完全一致。

只放行这些链批。其他 V_r 对局、其他模型或卡组的链批、V_{r+1} 与 H 仍需拒绝。

### 产物与缓存

证据组可以继续使用 E_r 作为证据视图标签，但必须保留来源批目录和来源 V_r 信息，使审计能够解释为什么 V_r 的种子出现在 E_r 证据中。不得改写已有 battle summary 的原始池标签，也不得修改历史 `seed-pools.json` 来伪造归属。

证据指纹需要包含新的白名单规则版本。否则旧缓存可能在新规则下被错误复用。若改变证据 schema 或指纹字段，需要同步更新 `groupUpToDate` 校验及相关测试。

### 已完成单元审计

恢复前，为上述三个已完成 r1 单元生成来源清单，至少比较：来源批目录、opponentRound、逐局种子和证据指纹。若修复后的合法证据集合与其实际输入不同，应在报告中标记该差异，再决定是否使这些单元失效并重跑；不得无记录地把它们视为同一实验条件。

### 契约同步

需要同步更新 [seed-pools.md](../../../contracts/seed-pools.md)、[seed-pools.ts](../../../../packages/gi-agent/src/runtime/plan-oneshot/seed-pools.ts) 的说明，以及涉及链批证据的注释。契约应明确：基础轮换仍是 `E_r = V_{r-1}`，当前代正式链批是额外的双向证据来源；这不是把整个 V_r 开放给反思。

## 验证要求

实现后需要在 [tournament-evidence.test.ts](../../../../packages/gi-agent/scripts/ops/tournament-evidence.test.ts) 和 [model-tournament-seedpools.test.ts](../../../../packages/gi-agent/scripts/ops/model-tournament-seedpools.test.ts) 覆盖以下情况：

1. r0 对 r1 的正式链批，其 V1 种子可用于 r1 的 r0 侧证据。
2. 同一 V1 种子若来自非链批、错误模型、错误卡组或未完成批次，仍然拒绝。
3. V0 的基础 E1 证据继续接受；V2、H 和未登记种子继续拒绝。
4. 同一链批的 r1 侧供 r2 使用时，按 E2 与 `C_2` 重新校验，不沿用 r1 的单元坐标。
5. 白名单与 battle 实际种子分配逐项一致，重复执行不改变清单或证据指纹。
6. 旧证据缓存不能绕过新白名单规则版本。

实施者还需运行包级类型检查和相关测试，并在恢复实验前只读重放 DeepSeek deck 3 的证据生成。只有确认 `31581012..31581015` 被合法接受、其他 V1 种子仍被拒绝后，才恢复 `pipeline --round 1`。不得直接修改 `state.json` 的 done 或 failures 来跳过验证。

## Alternatives considered

| 方案 | 决定 | 原因 |
|---|---|---|
| 排除所有 r1 对手，只保留 r0 对 r0 | 拒绝 | 违背链批双向证据用途，也会与 `tournament-archive.ts` 的保留规则冲突 |
| 把全部 V1 加入 E1 的 `expectedSeeds` | 拒绝 | 会放行与当前反思单元无关的评级对局，破坏证据隔离 |
| 修改历史 `seed-pools.json`，把链批种子追加到 E1 | 拒绝 | 改变冻结实验身份，并与轮换完全相等及碰撞检查冲突 |
| 删除已完成的 r1 链批后重试 | 拒绝 | 删除合法实验产物，且没有修正白名单错误 |
| 链批改用 E1 种子运行 | 拒绝 | 会改变正式 V1 赛程的种子分配，并混淆评级与证据的既有分配规则 |
| 按正式赛程增加 `C_r(X,di)` 补充白名单 | 采纳 | 保留链批双向证据用途，同时限制到当前反思单元对应的合法批次 |

## Consequences

修复后，E_r 的证据视图不再只包含 `V_{r-1}` 的对局；它还会包含当前代正式链批中第 r-1 代一方的视角。种子碰撞规则、报告和证据审计都需要识别这一明确例外，不能再把所有 V_r 种子一概视为越权输入。

本文只完成调查与方案记录。代码修改、测试、三个已完成单元的证据审计，以及实验恢复，均在用户确认方案后由当前会话执行。
