# Agent Note: V4.0 五模型 × 八卡组正式矩阵（方案 A）与 balanced-v1 环外测量

Status: implemented — 环内 9,080 批 / 36,320 局与环外 H 4,460 格 / 62,440 局全部完成（合计 98,760 局）、身份与覆盖核验 0 error；本批只做完整性口径核对，不含模型强度结论

> 管线 `tournament-v40-flash-r4-20261105`，产物根 `packages/gi-agent/output/tournament-v40-flash-r4-20261105/`（gitignored）。方案 A 的测量设计于 2026-11-04T16:58Z 冻结并预注册（`final-analysis.json` 的 `preregisteredAt` / `heldoutFrozenAt`）；管线于 2026-11-05 建立，配置、种子池与容量评估文件即日冻结。

## Problem

「五模型 × 八卡组从 r0 演化到 r4、再用独立封存池测一次」这件事此前没有任何一条管线跑完整：环内锦标赛与环外测量是两条互不引用记录的工具，封存池的消费登记也没有落到产物上。结果是任何「实验跑完了」的说法都无法被第三方按产物复算——既没有确定的分母（多少批、多少局），也没有可核对的消费状态（H 到底被读过没有）。

同时必须回答的是口径问题而不是强度问题：在 own-generations 证据口径下，环内胜率天然偏袒 plan 侧；封存池的 `sameGeneration` 各代之间没有对局连接。若不在预注册里写清「只做身份/覆盖/存储/吞吐核对，不作模型强度结论」，任何后续报告都会把不可比读数叠成一个「综合强度榜」。

## Decision

- 方案 A = 5 模型（deepseek-flash / qwen3.8-flash / glm-5.3-flash / mimo-v2.6-flash / minimax-m3.1-flash）× 8 中文名卡组 × r0→r4 环内，加 `balanced-v1` 环外测量。
- 环内：author 440 单元（5 × 8 × 11 份产物）、evolve 160（40 × 4）、battle 9,080 批；每格 4 局（`gamesPerCell: 2`，2 先 + 2 后）；`evidenceScope = own-generations`；赛程为同代跨模型全矩阵 + 同模型相邻代链（`chainGap: 1`）+ `selfCross: true`，`crossGeneration: none`。
- 环外：封存池 `H1`（31,220 raw seeds，169000000–169031219，`deriveVersion: 1`），`balanced-v1` 设计，4,460 格 × 14 局 = 62,440 局；每格 7 个 raw seed × 2 座次，同 seed 两座次成对、7 先 + 7 后；家族 `sameGeneration` 3,900 / `sameModelGeneration` 400 / `crossModelEndpoint` 160；H 局只写 `measure/`，不回喂任何计划。
- 预注册判据：只做身份/覆盖/存储/吞吐口径核对，不作模型强度结论；缺失与失败保持 missing，不按零胜处理；H 只在 r4 全部冻结且分析预注册后访问一次。
- 分析参数：Glicko-2 与胜率区间都用 seed-cluster bootstrap，`replicates = 200`，`bootstrapSeed = 20261105`——该值在读取任何评分结果之前固定为 `tournament.json.seedBase`（早已冻结、与结果无关），未做多 seed 择优。

## 完成状态与核验

- state：author 440 / evolve 160 / battle 9,080 = 9,680 个 done 键，`failures` 为空。
- 环内局数：r0 1,560 批 × 4 = 6,240 局；r1–r4 各 1,880 批 × 4 = 7,520 局；合计 36,320 局。
- r4 冻结（2026-11-08T16:23:56）：40 份不可变 `portfolio.r4.json` 的 sha256 与字节数逐条入档，配置与种子池输入 sha 一并记录；r4 battle 核验 1,880 批 / 7,520 局 / 唯一 seed 7,520 / `missingCells 0`，11 项 issue 全 0。冻结记录的 `h` 为 `{accessed: false, consumed: false}`，即 H 在这次冻结之前没有被读过。
- H 统一导出：`measure.json` = `cells 4460 / missingCells 0 / games 62440`；4,460 个 config 的 `outDir` 两两唯一；逐格 `seeds == config`、`perGame == 14`、每个 raw seed 恰好 2 局（seatPairs）、`planSide` 7/7、`winner ∈ {0,1,null}`、tally 与 summary 一致 —— 0 error；`symmetric = 54,600` 局、`anchor = 7,840` 局、缺 0 个批。
- 最终分析：13 次评分全部 `status = ok`（symmetric r0–r4 各 10,920 局、by-model r0–r4 各 8,960 局、anchor-sameModelGeneration 5,600、anchor-crossModelEndpoint 2,240、anchor-all 7,840）；5 份输入的 sha256 记录在案，分析后输入未变（`inputsUnchangedAfterAnalysis: true`）。
- H 的两次访问：全量一次因实现缺陷在导出身份校验处失败、修复后仅 `sameModelGeneration` 400 格 / 5,600 局第二次通过，`consumed` 在统一导出通过全 4,460 格核验后才置 `true`；事故与证据见 [measure cell 目录遗漏对手代导致的身份碰撞与二次访问](../bug-fix/2026-11-09-measure-cell-dir-identity-collision.md)。
- 恢复预算：r1–r4 共 32 个单元（r1 8、r2 7、r3 7、r4 10）在恢复 pass 用 12 轮；阻塞与恢复过程见 [mimo 余额阻塞与 r4 恢复](../bug-fix/2026-11-08-mimo-balance-blocker-and-recovery.md)。

## 读数与边界

环内（own-generations 自对局）：五模型各自的 8 个卡组计划从 r0 演化到 r4；不同代的环内对局矩阵不同（r0 无阶梯、r4 有 4 级阶梯），跨代环内胜率不可直接比较，也不能当作 held-out 泛化证据。环内读数只用于验证管线身份/覆盖/存储/吞吐，并为 H 提供「计划确实演化过」的背景。

环外（H1，balanced-v1），三类家族各给一种读数：

- `sameGeneration`（同代跨模型）：每代 40 名选手、10,920 局，按代单独评级；**各代之间没有对局连接，禁止跨代排序或合并成统一榜单**。按模型聚合的每代胜率（seed-cluster bootstrap 200）：deepseek 0.549–0.581、qwen 0.498–0.522、glm 0.468–0.505、mimo 0.508–0.522、minimax 0.406–0.444。逐格约 4,300 局、95% CI 半宽约 ±1.2–1.7pp。
- `sameModelGeneration`（同模型跨代链）：400 格 / 5,600 局，同模型同卡组、新代（p1）对旧代（p2），覆盖全部 `(r, o)`。新代对旧代整体 **0.5179 [0.5079, 0.5276]**（5,472 局，CI 排除 0.5）；增益主要来自「对 r0」的累计（r1-vs-r0 0.5403、r3-vs-r0 0.5463、r4-vs-r0 0.5347），相邻代之间基本打平（0.4982–0.5145）。该家族两侧是同一模型，模型胜率按构造恒为 50%，只读代际差。
- `crossModelEndpoint`（r4 vs r0 端点）：160 格 / 2,240 局，模型 A 的 r4 端点对模型 B 的 r0 端点。r4 端点整体 **0.5347 [0.5162, 0.5579]**（2,192 局）；按模型 deepseek 0.610、mimo 0.580、qwen 0.544、glm 0.507、minimax 0.431。该对比同时包含模型差异与代际差异，不能读作纯模型强度。
- 先后手：首位玩家 0.5016 [0.4975, 0.5059]（54,029 局）；r4 为 0.4921 [0.4846, 0.4998]，幅度约 0.8pp、上界勉强排除 0.5，只作该代的描述性观察，不作普遍规律。

四条边界，缺一条就会读错上面任何数字：

1. 本批预注册只做完整性/口径核对，**不构成「某模型最终最强」的结论**；要模型强度需要新的、预注册的跨代连通设计。
2. H 是计划对计划的模拟对局，不是人类棋力，也不外推到其他版本或卡池。
3. 全量统计包含 32 个恢复预算单元，本批未做预算校正或公平性敏感性分析，因此这些读数不能作为无 confounding 的跨模型强度比较。
4. 环境性未完成：`model-tournament.test.ts`（vitest）与 `tournament-measure.ts report` 在本机挂起，**未记为通过**；替代的可执行断言（`_verify-resolved-snapshot.ts`、`_verify-measure-cell-dirs.ts`、`_verify-h-cells.ts`、`_verify-evolve-gate.ts`、`verify-h-export.py`）与 `pnpm check` 通过。

## Alternatives considered

- 把环内与环外合成一个「综合强度榜」：symmetric 各代图不连通、anchor 混合代际与端点、环内是对手来自同批计划的自对局，三者不可比；合并只会把不可比读数叠成一个数字，排除。
- 把 `sameModelGeneration` 的 400 格按 missing 封账、不重跑：该家族是「演化是否逐代进步」的唯一环外读数，缺陷在实现层的目录命名而不在设计，按 missing 处理会让一整家族永久缺位，排除。
- 用第二次 H 访问的读数重新挑模型或调参后再出报告：那会使 H 的独立性失效并触发 consumption，排除；第二次访问只用于恢复同一预注册读数。
- 以环内胜率代替环外读数：环内 >50% 主要来自 portfolio 路径优势（plan 侧恒为 side0），排除。
- 多试几个 bootstrap seed 取更好看的区间：区间是抽样不确定度，不是可搜索的参数；按纪律在读取评分前固定为 20261105，排除。
- 把 40 份 sha、逐局读数、日志与图表搬进 docs：记录层承载结论与证据指针，产物体积与 gitignored 状态都要求留在 `output/`，排除。

## Consequences

方案 A 的完成可以按产物复算：环内按 `state.json` 的 9,680 个 done 键（含 author 440、evolve 160、battle 9,080），环外按 `measure.json` 的 `cells / missingCells / games` 与 4,460 个 config 的 `outDir` 唯一性，两边都给出确定的分母；合计 98,760 局。

恢复预算把「默认 10 轮 pass 跑不完的单元」与「恢复 pass 补齐的单元」区分开。任何引用本批读数的报告必须显式声明包含 32 个恢复单元且未校正；恢复只在 evolve 阶段改轮次预算，不改变种子分配、赛程与座次配对（现行规则见 [锦标赛与评级](../../../contracts/tournament-rating.md)）。

H 的两次访问成为可审计事实：`accesses` 两条、失败条目带 `completed-with-identity-failure` 与 `remediatedBy`、冲突现场保留；该子集不得被当作独立证据再分析（现行规则见 [种子池与最终分析](../../../contracts/seed-pools.md)）。

原始大产物继续留在 `output/tournament-v40-flash-r4-20261105/`：40 份 sha 与 `FREEZE-r4-20261108T162356.json`、逐局读数与日志、`final-analysis-20261109/`（`summary.json`、`tables.md`、13 份 ratings、`charts/*.svg`、`RUN-LOG.json`）、`analysis-r0-r2/` 的 34 份数据与 14 张图。
