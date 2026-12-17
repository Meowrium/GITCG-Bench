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

越权读写抛 `SeedPoolAccessError`。`readSeedPool` 校验代次：reflect/rating 必须与 `E_round` / `V_round` 一致；final-analysis 不能用 `readSeedPool` 旁路，必须用 `finalAnalysisSeedsOf(config, record, {at, artifacts})`——校验 final-analysis 记录、拒绝 consumed、追加 access 并返回新记录。opening-phase/experiment-tier 启用池隔离时，`seedPoolReservationErrors` 同时比较预留 seed 与其六路派生值；旧输入不调用即保持 legacy。

## 锦标赛与编排接线

`tournament.json` 给出 `seedPoolsFile` 时，model-tournament 在开跑前完成：池配置校验、每代评级批容量（V_r 至少覆盖该代全部批 × 2K 个 raw seed；schedule 出现的每一代，含 r0 的 V_0，都必须显式定义）、每代 reflect 的 E_r 覆盖、author/reflect/portfolio-compose/analyze 的 seedBase 派生值与池 raw+派生值的预留审计。任一项不满足即 fail-fast。LLM 重试的 seed 规则集中在 `llmAttemptSeedOf`（attempt 1 = base，attempt ≥2 = base + attempt × 1009）；预留审计登记 attempt 1..3 的全部值，`runLlmSubprocess` 在改 seed 前再用同一 `seedPoolReservationErrors` 检查一次。

实际对局不再使用 seedBase 梯：第 r 代每个对战批按批 key 码位序从 V_r 显式清单切片（每批 2K 个 raw seed），`plan:batch` 用 `config.seeds` 展开；trace / summary / perGame 写 `seeds` 与 `seedPool`（poolId / pool / deriveVersion / frozenAt）。reflect 组装证据时用 `reflectEvidenceSeedsOf(E_r)` 逐局核对 seed，并把证据组 summary 与逐局行标 `evidence`——V 升格为 E 后不沿用 rating 标签。

未给 `seedPoolsFile` = legacy：不分配池 seed、不写 `seeds` / `seedPool` 键，旧赛程与产物逐字节不变。

**`scripts/ops/plan-iterate.ts`（代际反思编排器）接入种子池的方式**：`config.seedPoolsFile` 或 `--seed-pools`（后者优先）启用，**只接 anchor 模式**——cross-pool 模式显式拒绝池配置而不是静默忽略（该模式的对局种子由 `plan:arena` 内部按 `--seed-base` 派生，假装隔离比报错更坏）。启用后：每个配对格从 `V_r` 显式清单按 batchKey 码位序切成不重叠的 K 段（K = `config.gamesPerMatch`，与锦标赛复用同一个 `allocateRatingBattleSeeds`），写进 `plan:batch` 的 `seeds` 与 `seedPool`；**跨轮不再复用同一 seed**（旧写法每轮每格共用 `--seed`，等于没有隔离）。开跑前审计 fail-fast：逐轮 `V_r` 容量、r ≥ 2 的 `E_r` 存在性、编排侧 reflect 采样 seed 与池的预留冲突（同一 `seedPoolReservationErrors` 判据）；r = 1 的证据来自 base-run、池里没有 `E_1` 时只报警告——无法核对就不假装核对过。写入 `<out>/seed-pools/manifest.json`，schema `plan-iterate-seed-manifest/1`：`source{seedPoolsFile,deriveVersion,frozenAt}`、`mode="anchor"`、`gameVersion`、`models`、`decks`、`gamesPerMatch`、`rounds`，`schedule[]` 逐轮给 `evidence`（= `E_r`；r=1 为 `null`）、`rating`（`V_r`）与 `batches[{batchKey,seeds,seedBase,seedPool}]`；排序固定为 rounds 升序 / batches 码位序 / seeds 池清单序，因此断点续跑不换种子；`evidence` / `rating` 的全量清单与 `batches[].seeds` 可作为跑两池批时的 seed 来源（批本身仍要手工跑 `plan:batch`，池归属仍由 `seed-pools/1` 判定）。

## H 一次性最终分析

`final-analysis/1` 记录只追加、不覆盖。预注册字段包括分析问题、plan/model 对象、分析方法、判据与可见产物；`accesses` 逐条记录实际读取的 H 产物与时点。

- 只用于预注册最终分析；任何访问不得早于 `preregisteredAt`，也不得读取未在 `visibleArtifacts` 中列出的产物。
- 任何根据 H 结果改计划、选模型、调参或决定继续实验，必须记一条 `kind=consumption` 事件；记录变为 `consumed=true`、`requiredNewHeldout=true`。
- 消费后不得再访问 H；同一 H 的第二次最终分析被 registry 校验拒绝，必须换新 H。
- H 不是秘密：池成员、派生算法、区间方法与报告口径公开，`disclosure` 固定声明 `secrecy: access-control-only`。隔离是访问协议，不是不可计算的秘密。
- **同一 H 的二次访问（合法条件）** — 「一次性」约束的是同一 H 的批量测量与最终分析整体，不是进程调用次数。前一次尝试因**实现缺陷**（产物路径、身份校验或导出）拿不到可校验收据、且导出在身份校验处 fail-fast（未生成 `measure.json` / `results.*`）时，允许对**受缺陷界定的全部格子**做第二次读取，条件是同时满足：① 种子不重抽、格子不挑选——重跑范围由缺陷界定，seed 枚举与预注册逐字节一致；② 冲突现场（冲突目录、导出失败日志、修复前的 config sha 与 cell 目录快照）全部保留为证据且不参与导出；③ 访问只追加，失败条目标 `completed-with-identity-failure` 并用 `remediatedBy` 指向成功条目，`consumed` 只在统一导出通过全量身份核验后置 `true`；④ 报告声明该子集被读两次，且不得据第二次读取改计划、选模型、调参或决定继续。统一导出仍失败，或需要按结果补跑 ⇒ 该 H 作废，换新 H。事故与证据清单见 [measure cell 目录遗漏对手代导致的身份碰撞与二次访问](../records/implemented/bug-fix/2026-11-09-measure-cell-dir-identity-collision.md)。

## H 承载的环外对称测量（balanced-v1）

环外对称测量以 H 的一次性最终分析为唯一来源，设计 = `balanced-v1`（生成器 `scripts/ops/tournament-measure.ts`，清单 `measure/measure.manifest.json` 记录 `design`/`rounds`/`seatPairs`/`games.perCell`/`byFamily`）。现行口径四条：① **格内成对**——格按无序对手对定义，对局按 `seatPairs` 成对采样：同 seed 两座次各一局；`alternateFirstPlayer` 只均分先后手，不保证同一 seed 两侧都被采样，因此不能替代它；② 每格 `games.perCell` 局（现行 14 = 7 个 raw seed × 2 座次，即每格 7 个 seed 簇），重采样单位是 seed cluster；③ 代次覆盖 r0..r4（`rounds=4` 表示 5 代）；④ 家族只有三个：`sameGeneration`（同代任意两名选手的无序对，选手 = 模型 × 卡组，跨模型与同模型跨卡组都在内）、`sameModelGeneration`（同模型同卡组的跨代对，代次对 (r, o) 取全部 o < r，含对 r0 的对角锚）、`crossModelEndpoint`（r4 对 r0 的跨模型两个方向）。

**覆盖判定**（决定这份 H 能否替代旧的环外对称测量）：旧规格三族——M0 跨模型 × 卡组、M0s 同模型跨卡组、M1 对冻结 r0 锚——中，M0 与 M0s 被 `sameGeneration` 覆盖，M1 的对角子集（同模型同卡组对 r0）被 `sameModelGeneration` 的 (r, 0) 格覆盖；`crossModelEndpoint` 是旧规格没有的新增家族。**唯一未覆盖的是 M1 的非对角子集**（同模型跨卡组对 r0，di ≠ dj）：它不在旧规格的既定判据（同代对称 + 冻结 r0 轨迹）内，因此不影响「这份 H 可替代旧测量」的判定；若要补齐，属于**新的**测量家族，必须同时满足：`enumerateBalancedMeasureCells` 新增该家族、cell 目录名带对手代次（否则重演目录碰撞）、使用新预注册的 seed 段（不得复用既有段）。该家族**尚未实现、未启动**，不得据现有报告声称已覆盖。

**不可拼接**：旧规格是「有序对 + 每对 14 个独立 seed 各跑一局 + `alternateFirstPlayer` 均分先后手」，现行是「无序对 + 7 个 seed 各跑两座次（`seatPairs`）」——同一格的 14 局在两种口径下种子与配对结构完全不同，格集合（家族与代次范围）也不同，数值只能各自按本口径读，不得跨口径相加、相减或按格对接。

## 冻结 plan 样本外重跑（G2 替代实现）

`frozen-plan-rerun/1` 冻结同一个 plan r（`planId` + 计划文件 `sha256` + 代次），在 `E_r` 的实际证据种子与全新的 `V_r` 种子上分别重跑**相同**矩阵：matchup × planSide × seat × opponent generation × gameVersion，每格局数一致。两池 seed 不相交；不允许跨代 plan 混合（逐行复核 planId/sha256/planRound）。

**输入行的生产者**（`src/runtime/plan-oneshot/frozen-rerun-rows.ts`，纯函数零 IO；CLI 壳 `scripts/ops/frozen-rerun-rows.ts`）把 `plan:batch` 的批次产物转成 `frozen-plan-rerun/1` 输入，硬约束前移到行生成阶段，错配不拖到 `validateFrozenPlanRerun` 才发现：① 每行 plan 身份——`planId` 与文件字节 `sha256` 取自**实际喂给 `plan:batch` 的计划文件**（`--plan`），代次由 `--round` 声明；`planId` 逐批与该批 `summary.planId` 核对，跨代计划混入即失败（`planRound` 写入每行与 `frozenPlan`，由 `validateFrozenPlanRerun` 复核）；② 池归属只由 `seed-pools/1` 的显式清单决定——一个 seed 必须属于且只属于一个池，两池重叠或 seed 不在任何池即 fail-fast；③ 矩阵格 = (matchup, planSide, seat, opponentModel, opponentRound, opponentPlanId, gameVersion)，同池同 seed 同格重复即拒；④ 平局记 0.5，与 `plan:gate` / `plan:rule-ablation` 的同口径一致；⑤ 声明却未实际跑到的 seed 只进 `warnings`，不补 0（补 0 会把「没跑」读成失败）。生产者只读两池 runDir 与池配置、只写 `--out`，默认 dry-run，`--write` 才写入文件。

**范围内的限制**（不得读成已自动化）：本链路只把「已跑完的对局」变成报告，**不启动任何对局**——`E_r` 与 `V_r` 两批仍需各自用 `plan:batch` 按同一冻结计划与同一矩阵跑出来；两池批的 seed 可取自 `plan-iterate --seed-pools` 落的 `plan-iterate-seed-manifest/1`（逐轮全量清单与逐批切片），但该清单只记录种子，不负责发起 `plan:batch` 运行。生产者不判断证据批是否真被 reflect 读过（那是 reflect 证据组装与访问控制的判据），也不核对模型名（`--model` / `--opponent-model` 是命令行声明，批次 `summary` 里没有模型字段）、墙钟与并发；`gameVersion` 取自各批 `summary`，两批不一致会让两池格集合不同，由矩阵一致性校验报错。一次调用只处理一个对手对（单个 `--matchup` 与两个 runDir），多格矩阵要逐对调用后自行合并 `rows`，当前没有合并工具。矩阵的座次设计也由跑批的人保证：生产者不读 `summary.seatPairs`，而 `plan-iterate` 的池批用 `alternateFirstPlayer`（每 seed 一局、不开 `seatPairs`），要满足「同 seed 两座次成对」需在批配置里显式开 `seatPairs`。`rerun` 的区间只对声明过的 seed 簇负责：簇数 <2 时 `warnings` 明写区间退化，报告照出但不可当分辨力证据。

统计口径：

- 重采样单位是 seed cluster，不是单局；
- 两池各自独立重采样，再对两次重采样的均值取差（`paired=false`）；
- 禁止 paired bootstrap：两池按定义没有相同 seed，逐种子配对不可执行；
- 共同随机数（CRN）只允许在同一池内跨 plan 的对照里使用；
- 区间用百分位 bootstrap，报告记录 replicates、seed、confidence。

报告分两栏：`inEvidence`（证据内）与 `outOfSample`（样本外），差值的 `method=independent-seed-cluster-bootstrap`。两池差**不直接称过拟合**：`claims.overfitting` 固定为 `not-established`，并写明对手组成、种子分布、局数等都可能贡献差异。

## 命令行

`scripts/ops/seed-pools.ts` 提供四个子命令，另有一个上游生产者脚本（cwd = `packages/gi-agent`）：

```text
pnpm exec gnx scripts/ops/seed-pools.ts audit --config=<seed-pools.json> [--final-analysis=<record.json> ...] [--rerun=<g2-input.json>] [--write] [--dry-run]
pnpm exec gnx scripts/ops/seed-pools.ts derive --seeds=1,2,3 [--json]
pnpm exec gnx scripts/ops/seed-pools.ts final-analysis --record=<record.json> [--config=<seed-pools.json>] [--artifacts=a,b --at=<iso>] [--consume --changes=plan,params --reason=...] [--write] [--dry-run]
pnpm exec gnx scripts/ops/seed-pools.ts rerun --input=<g2-input.json> [--config=<seed-pools.json>] [--out=<report.json>] [--write] [--dry-run]
pnpm exec gnx scripts/ops/frozen-rerun-rows.ts --evidence-run=<runDir> --rating-run=<runDir> \
  --plan=<frozen-plan.json> --model=<name> --round=<n> \
  --opponent-model=<name> --opponent-round=<n> --matchup=<label> \
  --seed-pools=<seed-pools.json> --evidence-pool=<id> --rating-pool=<id> \
  --out=<g2-input.json> [--write] [--dry-run] [--bootstrap-replicates=<n>] [--bootstrap-seed=<n>] [--bootstrap-confidence=<x>]
```

`audit` 与 `final-analysis` 默认只读；`--write` 才写入文件。`--dry-run` 只打印将写入的路径与摘要，不写文件。`rerun` 只计算报告（输入是已跑完的对局行），不跑引擎、不跑 LLM、不改旧 output。`packages/gi-agent/examples/seed-pools.example.json` 是一份合法配置样例（V0/E1/V1/E2/V2/H1，E1 = V0、E2 = V1），可直接用 `audit --config` 校验；`packages/gi-agent/examples/frozen-plan-rerun.example.json` 是一份可被 `rerun --input` 直接消费的输入样例（同 plan 身份 × 两池 × 两座次的最小矩阵）。

## 产物字段

逐局/逐产物标签：`pool`、`deriveVersion`、`frozenAt`、`rawSeed`、`visibleArtifacts`。批产物增量键：`seeds`（显式 raw 清单）与 `seedPool`（poolId / pool / deriveVersion / frozenAt），写入 trace、summary 与 perGame 行；evidence 组 summary 与逐局行把标签改为 `evidence`。审计报告：`schema=seed-pools-audit/1`、池清单、轮换、访问矩阵、错误/警告、H 记录摘要与可选的重跑报告。重跑报告：`schema=frozen-plan-rerun-report/1`、冻结 plan 身份、矩阵、两栏读数与区间（`inEvidence` / `outOfSample` / `difference.method=independent-seed-cluster-bootstrap` / `resampling{unit,independentPools,paired:false,replicates,seed,confidence}`）、`seedDisjoint`、`claims.overfitting="not-established"`、`warnings`。重跑**输入**：`schema=frozen-plan-rerun/1`、`frozenPlan{planId,planSha256,model,round}`、`evidencePoolId`/`ratingPoolId`、`rows[{pool,seed,planId,planSha256,planRound,cell{matchup,planSide,seat,opponentModel,opponentRound,opponentPlanId,gameVersion},outcome}]`（由上游生产者生成，默认 dry-run）。

## 兼容与断点

- 旧输入不强制提供池：`seedPoolModeOf(undefined)` 为 legacy；`tournament.json` 未给 `seedPoolsFile` 时不启用池分配/校验，赛程、种子派生与旧产物不变。
- `seedPoolsFile` 给出时，`model-tournament` 在创建/运行任何批之前读取并校验池配置，实际对局 raw seed 来自 V_r 显式清单；文件内容或赛程容量不合法即 fail-fast。
- 旧产物没有 pool 字段只表示未记录，不能反推池归属；与 seed-pools/1 产物不能按池混算。
- `deriveVersion` 变化是配对边界；池配置的 `deriveVersion` 必须等于当前派生实现，派生清单按该版本重算。
- 旧 `E_r`/`V_r` 口径下的 G2（两代不同 plan 的均值差）不再作为样本外读数；本契约的重跑是替代实现，旧报告不按新口径重写。

## 测试

`seed-pools.test.ts` 覆盖显式清单、派生漂移、跨池 raw/派生碰撞、轮换完全相等、访问越权、V 转 E 标签、H 记录绑定与 consumed、可见性与预留（含六路派生值）；`final-analysis.test.ts` 覆盖预注册、访问追加、consumed 与需要新 H、registry 拒绝、公开性声明与 dry-run；`frozen-plan-rerun.test.ts` 覆盖同 plan 身份、矩阵/局数/版本不一致、seed 不相交、paired 字段拒绝、独立区间与报告文案；`batch-runner-seedpools.test.ts` 用真实引擎固定 2 局实际使用 `seeds` 并写 `seedPool`；`scripts/ops/model-tournament-seedpools.test.ts` 固定 `battleBatchSeedsOf` 取池 seed（非 seedBase 派生）与初始化赛程/预留审计；`scripts/ops/seed-pools.test.ts` 覆盖 CLI 参数与 dry-run 不写盘；`frozen-rerun-rows.test.ts` 覆盖行生成的身份核对（planId/sha256/代次）、池归属（重叠/越界/不入池即拒）、矩阵格重复拒绝、平局 0.5、声明未跑 seed 只警告；`scripts/ops/plan-iterate.test.ts` 覆盖池切片不重叠、跨轮不复用、确定性、池标签与 seedBase、容量不足抛错、cross-pool 拒绝池配置、缺 `V_r`/缺 `E_r` 与 `E_1` 只警告、reflect 采样 seed 预留清单与清单同源性。
