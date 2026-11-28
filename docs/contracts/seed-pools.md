# 种子池与最终分析

> 口径契约（L4）：本文件是「E/V/H 种子池、H 一次性最终分析、冻结 plan 样本外重跑（G2 替代实现）」的现行 schema 与判定口径的唯一家。种子派生算法见 [随机种子派生](../development/random-seeds.md)；锦标赛术语与证据口径见 [锦标赛与评级](./tournament-rating.md)。

## 种子池模型

三个池互不相交，各有唯一消费者：

| 池 | 用途 | 谁能读/写 | 生命周期 |
|---|---|---|---|
| `E_r` | 第 r 代 reflect 的输入对局 | reflect 只读 | 当轮消费；内容来自 `V_{r-1}` |
| `V_r` | 第 r 代评级对局 | 评级通道读写 | 当轮不可见；之后升格为 `E_{r+1}` |
| `H` | 预注册最终分析 | final-analysis 只读 | 全程封存，一次分析后换新 H |

轮换固定为 `E_r = V_{r-1}`，与 own-generations 证据口径一致。`V_{r-1}` 升格为 `E_r` 之后只是证据，**不得仍称 heldout**；`seedPoolLabelAt` 是标签的唯一机械口径（V 在其代次为 `rating`，轮换后为 `evidence`，永远不为 `heldout`）。

配置是显式清单，不是区间推断：每个池同时写出原始 seed 清单与 `deriveGameSeeds` 完整派生清单。派生清单必须逐字段等于重算结果，漂移即报错。池配置还记录 `deriveVersion`、`frozenAt` 与 `visibleArtifacts`；`seedPoolArtifactTagOf` 生成逐产物标签（pool / deriveVersion / frozenAt / rawSeed / 可见产物）。

## 碰撞与可见性

跨池同时检查两类碰撞：原始 seed 重复，以及六路派生值（dice / shuffle×2 / search / policy×2）重复。池内重复同样报错。

唯一例外是已声明的轮换对 `E_r` / `V_{r-1}`：同一批种子按设计从 V 转为 E，两池的原始清单与派生清单必须**完全相等**；部分重叠不豁免，按碰撞处理。未声明轮换的 `E_r`（r ≥ 2）直接报错。

可见性：证据池可登记 reflect 可见产物；评级池与封存池在各自阶段不可见，`visibleArtifacts` 必须为空。V 转为 E 后，产物登记在新 E 池，而不是留在 V 池里冒充可见。

## 访问控制

访问矩阵是固定闭集，不按结果或模型调整：

- `reflect` 只能读 `E_r`，不能读 V 或 H；
- `rating` 只能读写 `V_r`，不能读 E 或 H；
- `final-analysis` 只能读 `H`。

越权读写抛 `SeedPoolAccessError`。`readSeedPool` 校验代次：reflect/rating 必须命中 `E_round` / `V_round`；final-analysis 不能用 `readSeedPool` 旁路，必须用 `finalAnalysisSeedsOf(config, record, {at, artifacts})`——校验 final-analysis 记录、拒绝 consumed、追加 access 并返回新记录。opening-phase/experiment-tier 启用池隔离时，`seedPoolReservationErrors` 同时比较预留 seed 与其六路派生值；旧输入不调用即保持 legacy。

## 锦标赛与编排接线

`tournament.json` 给出 `seedPoolsFile` 时，model-tournament 在开跑前完成：池配置校验、每代评级批容量（V_r 至少覆盖该代全部批 × 2K 个 raw seed；schedule 出现的每一代，含 r0 的 V_0，都必须显式定义）、每代 reflect 的 E_r 覆盖、author/reflect/portfolio-compose/analyze 的 seedBase 派生值与池 raw+派生值的预留审计。任一项不满足即 fail-fast。LLM 重试的 seed 规则集中在 `llmAttemptSeedOf`（attempt 1 = base，attempt ≥2 = base + attempt × 1009）；预留审计登记 attempt 1..3 的全部值，`runLlmSubprocess` 在改 seed 前再用同一 `seedPoolReservationErrors` 检查一次。

实际对局不再使用 seedBase 梯：第 r 代每个对战批按批 key 码位序从 V_r 显式清单切片（每批 2K 个 raw seed），`plan:batch` 用 `config.seeds` 展开；trace / summary / perGame 写 `seeds` 与 `seedPool`（poolId / pool / deriveVersion / frozenAt）。reflect 组装证据时用 `reflectEvidenceSeedsOf(E_r)` 逐局核对 seed，并把证据组 summary 与逐局行标 `evidence`——V 升格为 E 后不沿用 rating 标签。

未给 `seedPoolsFile` = legacy：不分配池 seed、不写 `seeds` / `seedPool` 键，旧赛程与产物逐字节不变。

## H 一次性最终分析

`final-analysis/1` 记录只追加、不覆盖。预注册字段包括分析问题、plan/model 对象、分析方法、判据与可见产物；`accesses` 逐条记录实际读取的 H 产物与时点。

- 只用于预注册最终分析；任何访问不得早于 `preregisteredAt`，也不得读取未在 `visibleArtifacts` 中列出的产物。
- 任何根据 H 结果改计划、选模型、调参或决定继续实验，必须记一条 `kind=consumption` 事件；记录变为 `consumed=true`、`requiredNewHeldout=true`。
- 消费后不得再访问 H；同一 H 的第二次最终分析被 registry 校验拒绝，必须换新 H。
- H 不是秘密：池成员、派生算法、区间方法与报告口径公开，`disclosure` 固定声明 `secrecy: access-control-only`。隔离是访问协议，不是不可计算的秘密。

## 冻结 plan 样本外重跑（G2 替代实现）

`frozen-plan-rerun/1` 冻结同一个 plan r（`planId` + 计划文件 `sha256` + 代次），在 `E_r` 的实际证据种子与全新的 `V_r` 种子上分别重跑**相同**矩阵：matchup × planSide × seat × opponent generation × gameVersion，每格局数一致。两池 seed 不相交；不允许跨代 plan 混合（逐行复核 planId/sha256/planRound）。

统计口径：

- 重采样单位是 seed cluster，不是单局；
- 两池各自独立重采样，再对两次重采样的均值取差（`paired=false`）；
- 禁止 paired bootstrap：两池按定义没有相同 seed，逐种子配对不可执行；
- 共同随机数（CRN）只允许在同一池内跨 plan 的对照里使用；
- 区间用百分位 bootstrap，报告记录 replicates、seed、confidence。

报告分两栏：`inEvidence`（证据内）与 `outOfSample`（样本外），差值的 `method=independent-seed-cluster-bootstrap`。两池差**不直接称过拟合**：`claims.overfitting` 固定为 `not-established`，并写明对手组成、种子分布、局数等都可能贡献差异。

## 命令行

`scripts/ops/seed-pools.ts` 提供四个子命令（cwd = `packages/gi-agent`）：

```text
pnpm exec gnx scripts/ops/seed-pools.ts audit --config=<seed-pools.json> [--final-analysis=<record.json> ...] [--rerun=<g2-input.json>] [--write] [--dry-run]
pnpm exec gnx scripts/ops/seed-pools.ts derive --seeds=1,2,3 [--json]
pnpm exec gnx scripts/ops/seed-pools.ts final-analysis --record=<record.json> [--config=<seed-pools.json>] [--artifacts=a,b --at=<iso>] [--consume --changes=plan,params --reason=...] [--write] [--dry-run]
pnpm exec gnx scripts/ops/seed-pools.ts rerun --input=<g2-input.json> [--config=<seed-pools.json>] [--out=<report.json>] [--write] [--dry-run]
```

`audit` 与 `final-analysis` 缺省只读；`--write` 才落盘。`--dry-run` 只打印将写入的路径与摘要，不写盘。`rerun` 只计算报告（输入是已跑完的对局行），不跑引擎、不跑 LLM、不改旧 output。`packages/gi-agent/examples/seed-pools.example.json` 是一份合法配置样例（V0/E1/V1/E2/V2/H1，E1 = V0、E2 = V1），可直接用 `audit --config` 校验。

## 产物字段

逐局/逐产物标签：`pool`、`deriveVersion`、`frozenAt`、`rawSeed`、`visibleArtifacts`。批产物增量键：`seeds`（显式 raw 清单）与 `seedPool`（poolId / pool / deriveVersion / frozenAt），写入 trace、summary 与 perGame 行；evidence 组 summary 与逐局行把标签改为 `evidence`。审计报告：`schema=seed-pools-audit/1`、池清单、轮换、访问矩阵、错误/警告、H 记录摘要与可选的重跑报告。重跑报告：`schema=frozen-plan-rerun-report/1`、冻结 plan 身份、矩阵、两栏读数与区间、重采样参数、结论边界。

## 兼容与断点

- 旧输入不强制提供池：`seedPoolModeOf(undefined)` 为 legacy；`tournament.json` 未给 `seedPoolsFile` 时不启用池分配/校验，赛程、种子派生与旧产物不变。
- `seedPoolsFile` 给出时，`model-tournament` 在创建/运行任何批之前读取并校验池配置，实际对局 raw seed 来自 V_r 显式清单；文件内容或赛程容量不合法即 fail-fast。
- 旧产物没有 pool 字段只表示未记录，不能反推池归属；与 seed-pools/1 产物不能按池混算。
- `deriveVersion` 变化是配对边界；池配置的 `deriveVersion` 必须等于当前派生实现，派生清单按该版本重算。
- 旧 `E_r`/`V_r` 口径下的 G2（两代不同 plan 的均值差）不再作为样本外读数；本契约的重跑是替代实现，旧报告不按新口径重写。

## 测试

`seed-pools.test.ts` 覆盖显式清单、派生漂移、跨池 raw/派生碰撞、轮换完全相等、访问越权、V 转 E 标签、H 记录绑定与 consumed、可见性与预留（含六路派生值）；`final-analysis.test.ts` 覆盖预注册、访问追加、consumed 与需要新 H、registry 拒绝、公开性声明与 dry-run；`frozen-plan-rerun.test.ts` 覆盖同 plan 身份、矩阵/局数/版本不一致、seed 不相交、paired 字段拒绝、独立区间与报告文案；`batch-runner-seedpools.test.ts` 用真实引擎固定 2 局实际使用 `seeds` 并写 `seedPool`；`scripts/ops/model-tournament-seedpools.test.ts` 固定 `battleBatchSeedsOf` 取池 seed（非 seedBase 派生）与初始化赛程/预留审计；`scripts/ops/seed-pools.test.ts` 覆盖 CLI 参数与 dry-run 不写盘。
