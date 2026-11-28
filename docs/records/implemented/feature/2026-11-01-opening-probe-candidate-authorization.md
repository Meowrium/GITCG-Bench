# Agent Note: opening 候选授权的纵向通道

Status: implemented — opening_rewrite 的首改按 section + entries 摘要绑定受测候选；driver 默认关闭的探针阶段按代生产并送达。

## Problem

`plan-reflect --route-audit on` 的 `opening_rewrite` 分支早已要求引用 `OpeningProbeV1` 候选，但独立重复实验 driver 从不生产、也从不送达 sidecar：每代 reflect 只能看到 evidence run 的原始目录，9/9 单元落到 `local_revision`。同时消费端的授权只按 section / layer / verdict / flip 判定，引用一个候选并不保证提交的 `revise_opening` 就是那个受测候选；`enumerateOpeningCandidates` 还把所有条目里的角色都当「已声明」排除，多代条件序列一旦覆盖全部角色就枚举不出候选。

## Decision

- **方向是授权条件**：`opening_rewrite` 要求 flip 闸通过 + `mechanism-shift` / `mechanism-flag` + `favourableToCandidate === true`。机制标签只说明端点动了、不说明利好候选：真实 adverse 候选（首发改 2203，flip 16/16、dealtThroughR3 15/16 下降、p=0.00026、`mechanism-flag`）在只看 flip+机制标签时会被授权成反向改写；方向为 `false`（反向）或 `null`/缺字段（不可判、旧旁档）一律不授权，证据段明写方向与 `cannot authorise`。
1. **候选 = 受测内容 + 内容摘要**：`OpeningProbeV1` 的每个候选同时落 `revise_opening.entries` 与 `sha256(canonical JSON(entries))`。`route-audit` 在审计提交时机械派生 `openingBindings`（逐 section：候选引用 / 候选 `planId` / 摘要），首改 `revise_opening` 必须同 section + 同摘要；同 section 多候选、`entries:null`、未受测 section 一律改树前拒绝。旧旁档缺摘要时可展示、不可授权（证据段也不声称可授权）。
2. **driver 阶段默认关闭**：`openingProbe` 配置开启后每代顺序 = evidence → opening-probe → 派生 reflect-input → reflect；探针以本代 parent plan 为基线，`--reuse-baseline` 复用证据读数，只服务 on 臂。无候选落 `opening-probe.blocked.json`（`reason=no-candidate`）并以 exit 2 退出，reflect 退回原始 evidence（`local_revision` / `keep` 仍可用），绝不强迫改写。
3. **预算分账**：探针用独立 charge kind 与 `budget.openingProbeGamesHardCap`，全局 `gamesHardCap` 继续只算 baseline / evidence / held-out；预留按上界、settle 按实际候选臂局数回填。
4. **枚举只干预首发条目**：`chooseActive` 候选只换首条 `characterDefId` + `reason`，其余条件/fallback 条目逐字段保留；只有首条的角色被排除（换成同一个是 no-op），后条里出现过的角色仍可作候选。

## 技术细节

- 纯函数/契约：`opening-candidate.ts`（canonical JSON + 摘要）、`opening-probe-contract.ts`（报告与阻塞记录常量）、`cli/route-audit.ts`（`openingBindings` 与首改闸）、`cli/route-audit-evidence.ts`（摘要自洽才产候选）。
- driver：`scripts/ops/route-strength-opening-probe.ts`（预注册 argv、报告/阻塞/失败身份校验、attempt 回退扫描、复制式派生输入 + 原子替换 + manifest）与 `route-strength-replicates.ts` 的阶段接线。
- 派生输入是全新临时目录里的**复制**（非硬链接）+ 旁档 + 逐文件 sha256 manifest，复用前校验身份与 manifest；原始 evidence 只是读。
- **探针读取时机**：probe-enabled 的 on 单元 evidence 封存延后到探针读完整 8 局阶梯之后，仍用同一 `archiveEvidenceBatch`（固定索引 2/8、原磁盘预算）；reflect 拒绝未封存证据，避免 on 臂读到 8/8 而 off 臂只有 2/8。报告 `seeds` 只写实际可读种子（补跑场景可为 2/8 子集，如实低 n；机制闸的 p/α 门槛不会因低 n 放行），每候选记录真实 paired n。
- 探针 side 恒为集中常量 0：evidence 批把本侧计划归档在 `plan.side0.json`，座位交替由 `alternateFirstPlayer` 承担。

## Alternatives considered

- **只放宽 `route-audit` 的 flip / section 条件**：会让任意手写 opening 借受测候选之名通过，正是要修的口径漏洞。
- **让 driver 直接往原始 evidence 目录写 sidecar**：破坏「原始 evidence 只读」，且会污染已归档批次；改为派生目录。
- **派生目录用硬链接克隆**：省字节，但与原始 evidence 共享 inode，写派生目录可能改到原始字节，且「在旧目录上补文件」会残留旧代克隆；改为复制 + 全新目录 + 原子替换。
- **探针在 off 臂也跑以保持对称**：off 臂没有 `opening_rewrite` 通道，只会翻倍机时；改为 on-only。
- **探针计入全局 `gamesHardCap`**：会挤占 retry 额度并让 planned 游戏校验失去意义；改为独立 cap，全局 cap 维持原口径。

## Consequences

- on 臂每代多一次机械探针（候选上限 × 局数，基线 0 额外机时）；不跑真实对局时只能由 dry-run 与 mocked 单测验证纵向通路。
- 旧实验留下的 legacy 旁档不再能授权 `opening_rewrite`，需要重跑探针；这改变了既有产物的可用性，但不放宽任何判定。
- 方向闸让「机制显著但方向不利」的候选（真实 adverse 案例：dealtThroughR3 下降、p=0.00026、`mechanism-flag`）不再被误授权为反向 opening 改写；编排侧不必再自行用 `favourableToCandidate` 预过滤。
- 无候选/失败状态是可诊断记录，不构成强度或路线健康结论；off 臂与默认关闭路径的 argv、产物与预算账保持不变。
- **口径断点**：单树 `# Opening probe` 段现在按本轮 `plan.planId` 做新鲜度校验（portfolio 用生效层 `planId`）。`--route-audit off` 复用 raw evidence 时，raw evidence 里错代/错树的旧旁档从「照常注入」变为「一行降级、不注入」，因为旧旁档描述的不是本轮这棵树。
