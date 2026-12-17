# Agent Note: measure cell 目录遗漏对手代导致的 H 身份碰撞与二次访问

Status: implemented — `measureCellDir` 对 `sameModelGeneration` 追加 `__o<oppRound>`，只重跑该家族 400 格 / 5,600 局并对全 4,460 格统一 export；`consumed` 在导出通过后才置 `true`，冲突现场保留

## Problem

H 的 4,460 格已全部跑完（`run 完成：4460 个批`），但 export 在身份校验处 fail-fast：side1 trace 的 `portfolioId` 与按 `o0` 期望的值不符，未生成 `measure.json` / `results.*.json`，`consumed` 保持 `false`。这不是统计失败，而是产物路径设计缺陷导致的同代数据互相覆盖。

根因在 `scripts/ops/tournament-measure.ts` 的 `measureCellDir()`：它只拼 `r{planRound}/family/{planModel}/d{planDeck}/vs/{oppModel}/d{oppDeck}`，**遗漏了 `cell.oppRound`**。`sameModelGeneration` 家族对每个「模型 × 卡组」有 10 个 `(r, o)` 组合（r = 1..4，0 ≤ o < r），目录只按 r 区分，于是同一 r 下不同 o 的格子写入同一目录、互相覆盖 `game-0001..0014` 与 `summary.json`。

影响范围由 `measure/IDENTITY-COLLISION-20261109.json` 量化：`cells 4460 / uniqueOutDirs 4220 / collidingOutDirs 120 / cellsInCollidingDirs 360`。`sameGeneration` 3,900 格与 `crossModelEndpoint` 160 格目录唯一、身份可校验，共 4,060 格未受影响；`sameModelGeneration` 的 400 格中 360 格落在 120 个被 2–4 格共享的目录里（另有 240 格没有独立目录），哪一代的数据留存取决于写入顺序，因此该家族 400 格全部不可信。

同一访问还有第二处缺陷，在任何 H 对局之前已经修复：首次 `gen` 产出 `91000000–91031219`，而预注册是 `169000000`（`169000000–169031219`）。原因是 `tournament.resolved.json` 快照未透传 `measureFirstSeed`，measure CLI 回退历史默认 `91_000_000`；`formal-config-audit` 从 `tournament.json` 读该字段，所以审计当时仍然通过，缺陷只在 measure CLI 读 resolved 快照时暴露。

## Decision

- 只改路径：`measureCellDir()` 对 `sameModelGeneration` 追加 `__o${cell.oppRound}`，其余家族路径逐字节不变（回归检查 `legacyDrift = 0`），已完成的 4,060 格继续有效。
- 只重跑受缺陷界定的范围：`sameModelGeneration` 全部 400 格 / 5,600 局，同 seed、不重抽、不挑选格子；其余 4,060 格不重跑。
- 冲突现场保留为证据并排除在导出之外：160 个无 `__o` 的旧目录、`measure/export.log`、`IDENTITY-COLLISION-20261109.json`、`PRE-FIX-config-shas-20261109.json`、`PRE-FIX-cell-dirs-20261109.json`。
- 首 seed 缺陷改为在 `resolvedSnapshotOf()` 里透传 `measureFirstSeed`（缺省不写该字段，未配置该字段的实验逐字节不变）；修好后只重新 `gen` 一次，此后 H 期间不再 `gen`，只允许同一修正配置的幂等 `run` 续跑。
- 访问登记只追加：`accesses[0]` 记 `completed-with-identity-failure` 并以 `remediatedBy` 指向 `accesses[1]`（仅 `sameModelGeneration` 400 格 / 5,600 局）；`consumed = true` 只在统一 export 通过全 4,460 格身份核验后才置位。

## 核验

- 重跑前预检：重新 `gen` 后恰好 400 个 config 变化、4,060 个逐字节不变；`measure.manifest.json` 的 sha 不变；`_verify-h-cells.ts` 校验 4,460 个 config 的 seeds 与预注册枚举完全一致（未重抽、未改 seed）。
- 统一 export（`export2.log`）：`symmetric=54600 局，anchor=7840 局，缺 0 个批`；`measure.json` = `cells 4460 / missingCells 0 / games 62440`；4,460 个 `outDir` 两两唯一、`sameModelGeneration` 全部带 `__o`；逐格 7 个 raw seed × 2 座次、`perGame 14`、`planSide` 7/7、tally 与 summary 一致 —— 0 error。
- 首 seed 修复后：`tournament.resolved.json` 的 `measureFirstSeed = 169000000`；重生成 `gen` 后 `rawSeeds 31220`、`uniqueSeeds 31220`、`seedFirst 169000000`、`seedLast 169031219`；`verify-h-configs.py` 逐格核对 side0/side1 的 portfolio 路径与文件名，4,460 个 config 两侧路径不一致 0 处。
- 输入 sha256：`measure.json 0a985b64…`、`results.symmetric.json 4b895f7d…`、`results.symmetric.by-model.json f38f182a…`、`results.anchor.json 4b7f2e93…`、`measure.manifest.json 77b8dbf6…`。

## Alternatives considered

- 把 400 格按 missing 封账、H 判「部分完成」：该家族是「演化是否逐代进步」的唯一环外读数，缺陷在实现层而不在设计，按 missing 处理会让一整家族永久缺位，排除。
- 修好目录但不重跑，按「哪个 o 的文件还在」逐格认领：留存哪一代取决于写入顺序，认领会把不同对手代的局混作同一格，排除。
- 为补齐 o 维度直接重跑全部 4,460 格：4,060 格目录唯一且身份可校验，重跑只会扩大对封存池的读取面，排除。
- 把 `sameModelGeneration` 的 `(r, o)` 折叠掉、只按 r 报告：折叠会改变预注册的家族定义，排除。
- 沿用旧 `gen` 的 91M 种子继续跑、事后换成预注册值：种子是预注册的一部分，换值即重抽，排除。
- 在第二次访问里顺带按结果补跑其它代际的缺失：那是按结果挑选重跑，等于把 H 变成可挑选的样本池，排除。

## Consequences

预注册的「H 只访问一次」在事实上变成了同一子集的两次读取：全量一次失败、`sameModelGeneration` 400 格第二次成功。`consumed = true` 之前不存在任何读数（未生成 `measure.json` / `results.*.json`），这是结论边界的前提。二次访问的合法条件、须保留的证据清单与结论边界已写成现行规则，见 [种子池与最终分析](../../../contracts/seed-pools.md)。

该子集在报告中必须声明被读两次；不得据第二次访问的读数改计划、选模型、调参或决定继续实验。若统一导出仍然失败、或需要按结果补跑，这个 H 作废并换新 H。

目录唯一性与身份校验的分工被固定下来：路径唯一性由 `measureCellDir()` 保证，身份由 export 的 `assertMeasureTraceIdentity` 逐 trace 校验。后者捕获了前者的缺陷，说明「导出前逐 trace 身份核验」不是可选项。

证据留在 `output/tournament-v40-flash-r4-20261105/`：`BLOCKER-H-IDENTITY-20261109.md`（失败点与影响范围）、`measure/IDENTITY-COLLISION-20261109.json`（120 个冲突目录与各自 seeds 首值）、`measure/export.log`（失败堆栈）、`measure/PRE-FIX-config-shas-20261109.json` 与 `measure/PRE-FIX-cell-dirs-20261109.json`（修复前快照）、`RECOVERY-h-measure-seed-wiring.json`（首 seed 缺陷与重生成核验）、以及保留未删的旧冲突目录。
