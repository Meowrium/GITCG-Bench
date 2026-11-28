# Agent Note: 统一随机源派生、合法范围与产物契约

Status: implemented — 派生算法、范围校验与逐局产物已落地；种子池、泛化性读数与评级改造未实施

## Problem

批跑的随机性由三处临时约定拼成，彼此不一致，且都没有产物可核对。其一，局种子被同时当作引擎骰种子使用，两副牌的洗牌种子用 `seed + 1 / seed + 2` 线性推进，局 i 的玩家 1 与局 i + 1 的玩家 0 拿到同一个洗牌种子，整批只买到约一半的不同牌序；相邻局骰流只差 minstd LCG 的常数平移，不是独立样本。其二，种子 0 是 LCG 的不动点，旧引擎既不拒绝 0，默认生成器也可能产出 0，整局骰面会冻结。其三，三个 ISMCTS 自对弈入口把 `shuffleSeed` 写在 `CreateInitialStateConfig` 顶层，而引擎只读每副牌的 `shuffleSeed`，洗牌实际退回 `Math.random()`；这些入口也没有传 `randomSeed`。门控搜索则直接读 `GameState.iterators.random` 的当前值当搜索种子，搜索与对局随机共用一个状态。

## Decision

引擎只接受 `[1, 2147483646]` 内的种子，`createInitialState` 对 `randomSeed` 与两副牌的 `shuffleSeed` 做 fail-fast；默认生成器不产 0；接受 `randomSeed: 0` 属于被移除的旧行为。一个 raw seed 按固定算法与域派生六路引擎种子：`dice`、`shuffle:0`、`shuffle:1`、`search`、`policy:0`、`policy:1`。算法固定为 UTF-8 编码的字段载荷、带最终雪崩的 32 位混合（splitmix32 一族，非 FNV-1a），输出映射到合法区间；同一局内的碰撞按固定顺序确定性重派生。每局产物记录 `deriveVersion` 与完整派生清单，批次摘要与 `perGame` 行同样记录，旧产物缺少这些键时按未记录处理。

完整契约（算法常量、编码、域表、调用点、产物字段、兼容断点）见 [随机种子派生](../../../development/random-seeds.md)。

## Implementation

`packages/core/src/random.ts` 是算法与域的唯一实现：`RANDOM_SEED_DERIVE_VERSION`、`RANDOM_SEED_MIN/MAX`、`deriveSeed`、`deriveGameSeeds`、`resolveUniqueSeed`、`findDerivedSeedCollisions`，并由 `packages/core/src/index.ts` 导出。`packages/core/src/game.ts` 增加范围校验；`packages/core/src/base/state.ts` 的默认种子改为非零生成。

`packages/gi-agent/src/sandbox/seeded-game.ts` 负责把派生清单接到两副牌与初始状态，`SandboxRunner.runOne`、`batch-runner`、三个 ISMCTS 自对弈入口与 benchmark 入口都经它或同一核心函数取种子。`batch-runner` 每局只派生一次，同一清单同时用于引擎与 trace/summary；`NN` / `random` 对手改走本侧 `policy` 域；`PlanPlayerIO` 的 `searchSeed` 改走 `search` 域，`searchGate` 不再读骰流当前值。gen-vs-gen 的两侧 ISMCTS 也统一走 `search` 域，再按物理侧固定 XOR（0x1111 / 0x2222）分离，产物记录 `derive_version` / `search_seed_scheme` / `search_seed_base` / `side_search_seeds`；`policy` 域只给 Baseline / Random / NN 策略玩家。

策略与 MCTS 选择的随机源也统一：`BaselinePolicy` 接受 `policySeed` / `rng`，temperature 采样与缺失 `candidate_id` 的兜底 id 都走该 RNG；`MctsConfig` 接受 `seed` / `rng`，`MctsPolicy` 接受 `mctsSeed` / `mctsRng` 并提供 `setSearchSeed`；`PolicyPlayerIO` 接受 `seedDerivation`，按本侧注入 `derivedSeeds.policy[side]` 与 `derivedSeeds.search`。未传 seed/rng 的旧默认（ISMCTS 的 `Date.now()`、策略的 `Math.random()`）在文档与 JSDoc 中明确标注为非复现模式，不属于 seeded contract。

## Alternatives considered

- 保留 `seed + 1 / seed + 2` 只换 PRNG：不解决牌序复用与相邻局相关性，且引擎骰面读取的是低位，换 PRNG 不改变派生结构，因此不采用。
- 只用域字符串拼接、不固定整数序列化与 UTF-8：同一 `deriveVersion` 无法跨实现复现，产物里的派生值不可核对，因此把编码写进契约。
- 只用 FNV-1a 一类无最终雪崩的哈希：乘法哈希的低比特保留结构，而 `% 8` 与 `% n` 恰好读低比特，因此使用带最终雪崩的 splitmix32 混合。
- 让派生值冲突时随机重试或按批重排：破坏“同 `(rawSeed, deriveVersion)` 同清单”，跨进程与并发下不可复现，因此采用按固定顺序的确定性重派生，跨局碰撞只审计、不自动改种子。
- 在本批一并实现种子池与泛化性读数：它们需要独立的证据/评级/封存池划分与评级管线，和本批的派生契约不是同一件事；本批只把派生、范围与产物打稳，池归属留待单独批次。

## Consequences

旧产物与新产物不能按同 raw seed 逐局比较：派生算法改变了同一 raw seed 产出的骰流与牌序，`deriveVersion` 相同的两批才能按种子核对开局。`randomSeed: 0` 从可运行变为报错，依赖 0 的旧脚本必须改种子。同 raw seed 的跨组配对只覆盖开局段；不同策略消耗骰流的次数不同，整局事件不会逐点对齐，实验报告不得声称整局对齐。

未实施的部分明确保留：种子池的归属与轮换、G1–G3 泛化性读数、Glicko 区间改造均不在本批范围内；设计稿中这些条目继续保持待定状态。
