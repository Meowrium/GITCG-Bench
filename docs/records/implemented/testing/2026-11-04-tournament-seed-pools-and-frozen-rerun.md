# Agent Note: 种子池隔离、H 一次性最终分析与冻结 plan 重跑

Status: implemented — E/V/H 池配置、H 一次性记录与 G2 替代实现已落地；G1/G3/Glicko 与大规模实验不在本批

## Problem

锦标赛同时要回答「谁更强」与「模型是否只记住了看过的随机性」，旧实现两个都没答对。

种子派生契约已把同一 raw seed 的六路引擎种子固定下来，但**哪些 raw seed 属于证据、哪些属于评级、哪些封存**没有配置面：`plan-iterate` 每轮复用同一 `seedBase`，证据与评级共用种子，评级含 in-sample 成分；H 也没有访问记录，看过一次 H 再据此调参不会被发现，同一 H 可以被反复用来做“最终分析”。

旧 G2 更不可计算：`E_r = V_{r-1}` 是 plan r−1 实际打出的对局，`V_r` 是 plan r 的对局，两池胜率差同时混入 plan 代际、seed 与对手代次；两池按定义没有相同 seed，却要求逐 seed 配对 bootstrap，数学上无法执行。

## Decision

采用 `seed-pools/1`、`final-analysis/1` 与 `frozen-plan-rerun/1` 三个 schema，口径以 [种子池与最终分析](../../../contracts/seed-pools.md) 为唯一家。

- 三个池显式列出原始 seed 与完整派生清单；跨池同时查 raw 与派生值碰撞。轮换固定 `E_r = V_{r-1}`，轮换对必须完全相等；V 升格为 E 后只能标 `evidence`，不得仍称 heldout。
- 访问矩阵固定：reflect 只读 E、评级读写 V、final-analysis 只读 H；越权抛错。
- H 只用于预注册最终分析；访问只追加，基于 H 改计划/选模型/调参/决定继续即 `consumed` 并要求新 H；registry 拒绝同一 H 的第二次最终分析。H 不是秘密，公开算法与池成员写进披露声明。
- G2 改为：冻结同一个 plan r，在 `E_r` 与全新 `V_r` 上重跑相同矩阵（matchup × planSide × seat × opponent generation × gameVersion），两池 seed 不相交；各自按 seed cluster 独立重采样后取差，禁止 paired bootstrap。CRN 只保留在同一池内跨 plan 的对照。报告分「证据内 / 样本外」两栏，差值不直接称过拟合。

## Implementation

`packages/gi-agent/src/runtime/plan-oneshot/seed-pools.ts` 是池 schema、解析、碰撞、轮换、访问与标签的唯一实现；`final-analysis.ts` 负责 H 记录的创建、解析、访问/消费与 registry 校验；`frozen-plan-rerun.ts` 负责矩阵与身份校验、两池独立 bootstrap 与报告；三者由 `plan-oneshot/index.ts` 导出。H 的读取只能经 `finalAnalysisSeedsOf(config, record, {at, artifacts})`：校验 final-analysis 记录、拒绝 consumed、追加 access；`readSeedPool` 不提供只能凭 poolId 反复读 H 的旁路。

`packages/gi-agent/scripts/ops/seed-pools.ts` 提供 `audit` / `derive` / `final-analysis` / `rerun` 四个子命令，`--dry-run` 零写盘。`tournament-config.ts` 增加可选 `seedPoolsFile`；给出时 `model-tournament.ts` 在创建/运行任何批之前读取并校验池配置，并做赛程容量、E_r 覆盖与 seedBase 派生值（author/reflect/portfolio-compose/analyze 与池 raw+六路派生值）的预留审计。LLM 重试 seed 的规则集中在 `llmAttemptSeedOf`（attempt ≥2 = base + attempt × 1009）；预留审计登记 attempt 1..3 的全部值，`runLlmSubprocess` 在改 seed 前再用同一 `seedPoolReservationErrors` 检查一次。实际对局由 `battleBatchSeedsOf` 从 V_r 的显式清单按批切片，`plan:batch` 用 `seeds` 展开并写 `seedPool`/`deriveVersion`/`frozenAt`；reflect 用 `reflectEvidenceSeedsOf(E_r)` 逐局核对证据并标 evidence。缺省为 legacy，旧赛程、种子派生与产物逐字节不变。opening-phase 与 experiment-tier 的校验入口在传入 `seedPools` 时实际调用 `seedPoolReservationErrors`（含六路派生值比较）。

测试：`seed-pools.test.ts` 覆盖显式清单、派生漂移、跨池 raw/派生碰撞、轮换、越权读写、V 转 E 标签、H 记录绑定与 consumed、外部预留与六路派生值；`final-analysis.test.ts` 覆盖预注册、访问追加、consumed 与新 H、registry、公开性声明；`frozen-plan-rerun.test.ts` 覆盖同 plan 身份、矩阵/局数/版本不一致、seed 不相交、paired 字段拒绝与独立区间；`batch-runner-seedpools.test.ts` 用真实引擎证明 2 局实际使用显式 seeds 并写池标签；`scripts/ops/model-tournament-seedpools.test.ts` 固定池 seed 分配（非 seedBase 派生）与初始化审计；`scripts/ops/seed-pools.test.ts` 覆盖 CLI 与 dry-run。

## Alternatives considered

- 把池成员做成 seed 区间而不是显式清单：区间无法表达轮换后的复用，也无法逐项审计派生值；排除。
- 只查 raw seed 不查派生值：域分隔不保证哈希不碰撞，跨池派生值重复同样污染独立性；排除。
- 让 H 可多次使用、只记录访问：看过 H 后调参再复用同一 H，最终分析不再独立；排除。
- 用逐 seed 配对 bootstrap 计算 G2：两池 seed 按定义不相交，配对需要不存在的同一批种子；排除。
- 用同一 plan 的 E_r 与 V_r 直接相减并称过拟合：差值混入对手组成、种子分布与局数；排除，改为两栏读数 + `not-established` 的结论边界。
- 在本批一并实现 G1/G3 与 Glicko 逐 seed 区间：它们需要独立的规则匹配与评级重采样管线，和种子池/重跑不是同一件事；留在后续批次。

## Consequences

种子池隔离要求每代显式维护 E/V/H 清单；池配置漂移（派生值、轮换、可见产物）在 CLI 与 `model-tournament` 前置校验中 fail-fast。旧输入不提供池配置时行为不变，因此不能把旧批次与新池批次按池混算。

H 被消费后必须换新 H；这会让“看完最终分析再改实验”的路径显式留下记录，而不是静默复用。公开算法与池成员意味着 H 的强度来自预注册与一次性的访问协议，不是秘密材料。

G2 报告只支持 plan 级、seed 级的重跑差；不能据此推出模型级能力，也不把差值直接解释为过拟合。旧的两代均值差报告不再称为样本外读数。

G3 与 Glicko seed-cluster bootstrap 在后续批次落地，见 [G3 描述性 seed 稳健性与 Glicko seed-cluster bootstrap](./2026-11-04-tournament-g3-glicko-seed-cluster.md)；G1 仍未实施。
