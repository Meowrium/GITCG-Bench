# 随机种子派生

本页写引擎与 `@gi-tcg/agent` 之间现行的随机种子契约：哪些值进入引擎、如何从一个局种子派生它们、合法范围、产物字段与兼容边界。实现单一来源是 `packages/core/src/random.ts`（常量、编码、哈希、域与碰撞处理）；调用方的接线在 `packages/gi-agent/src/sandbox/seeded-game.ts`。

## 引擎种子与合法范围

引擎只接受两个种子字段：`GameConfig.randomSeed`（骰流与引擎内其它随机）和 `DeckConfig.shuffleSeed`（每副牌的初始洗牌）。二者的合法范围都是闭区间 `[1, 2147483646]`，即 `[RANDOM_SEED_MIN, RANDOM_SEED_MAX]`，其中上界等于引擎 minstd LCG 的模数 `2147483647` 减一。

0 不是合法种子：`nextRandom(0) = 0` 是 LCG 的不动点，整局所有抽样会冻结在同一个值。模数本身也不合法，因为它与 0 同余。旧版本接受 `randomSeed: 0`，这属于有意的兼容断点：`Game.createInitialState` 现在在构造初始状态、洗牌之前直接抛 `GiTcgDataError`，同时校验两副牌的 `shuffleSeed`。未提供 `shuffleSeed` 时引擎仍退回 `Math.random()` 洗牌，这条非确定性路径保留给不需要复现的调用方。

默认生成器 `randomSeed()` 返回 `[1, 2147483646]` 内的整数，因此不带显式种子的默认开局也不会落到 0。

## 派生版本与算法

`RANDOM_SEED_DERIVE_VERSION` 是派生契约的版本号，当前为 `1`。哈希常量、输入编码、域词表或输出范围任一变化都必须提升该版本；每局产物记录实际版本，换版本后的对局不能按种子与旧产物配对。

派生输入是一段 ASCII 载荷：

```text
<deriveVersion>:<rawSeed>:<domain>:<index>:<attempt>
```

字段序列化规则固定：整数用十进制（无前导零、负号表示负数、`-0` 归一为 `0`），只接受安全整数；整段载荷按 UTF-8 编码成字节序列。实现不使用 `TextEncoder`，UTF-8 编码逻辑固定在 `random.ts` 内，避免宿主差异。

哈希对字节序列做 32 位滚动混合，再做一次最终雪崩：

```text
h = 0x9e3779b9 ^ byteLength
for each byte b:
  h = (h ^ b) * 0x85ebca6b mod 2^32
  h = rotl32(h, 15)
hash = mix32(h)
```

`mix32` 是 splitmix32 / murmur3 `fmix32` 一族的最终混合，常数为 `0x21f0aaad` 与 `0x735a2d97`。没有最终雪崩的哈希（例如只用 FNV-1a）会把结构留在低比特，而引擎正是用 `% 8` 取骰面、用 `% n` 取洗牌下标，因此这里明确不使用 FNV-1a。

输出映射为 `RANDOM_SEED_MIN + (hash % (RANDOM_SEED_MAX - RANDOM_SEED_MIN + 1))`，结果恒在 `[1, 2147483646]` 内。

## 域

同一局种子按域派生六路互相独立的随机源。`index` 是域内的物理侧编号，`attempt` 是碰撞重派生计数（首次为 0）。

| 域 | `index` | 用途 | 消费方 |
|---|---|---|---|
| `dice` | 0 | `GameConfig.randomSeed` | 引擎骰流、洗牌外的引擎随机 |
| `shuffle` | 0 / 1 | 两副牌的 `DeckConfig.shuffleSeed` | 引擎初始洗牌 |
| `search` | 0 | 引擎 ISMCTS / 门控搜索的基础种子 | `searchGate`、ISMCTS 自对弈与 benchmark |
| `policy` | 0 / 1 | 策略侧自有 PRNG 的种子 | `RandomPlayerIO`、`NnPlayerIO`、gen-vs-gen 两侧 |

`deriveGameSeeds(rawSeed)` 按固定顺序（`dice`、`shuffle:0`、`shuffle:1`、`search`、`policy:0`、`policy:1`）产出完整清单 `{ deriveVersion, rawSeed, seeds: { dice, shuffle: [0,1], search, policy: [0,1] } }`。raw seed 只是局的标识，不是引擎种子，也不直接喂给任何引擎字段。

## 碰撞处理

域分隔只保证同一 raw seed 的六路取值按不同输入派生，不保证哈希不碰撞。契约因此规定确定性的碰撞处理。

单局内：按上表固定顺序逐个接受派生值；若新值等于已接受值，就以 `attempt + 1` 重派生，直到不与任何已接受值重复。同一 `(rawSeed, deriveVersion)` 的处理过程是确定的，发生重派生时清单额外记录 `rederived: { <key>: <attempts> }`。

跨局：`findDerivedSeedCollisions(rawSeeds)` 对一批 raw seed 的全部派生值做检查并返回碰撞对。它不自动改种子，也不实现种子池归属；批次侧可在消费前用它做一次审计。同一批次内同一 `(rawSeed, deriveVersion)` 恒得到同一清单，因此按局重放不需要额外状态。

## 调用点

核心侧：`packages/core/src/base/state.ts` 的默认配置使用非零 `randomSeed()`；`packages/core/src/game.ts` 的 `createInitialState` 对 `randomSeed` 与两副牌的 `shuffleSeed` 做范围校验。

`@gi-tcg/agent` 侧的接线集中在 `packages/gi-agent/src/sandbox/seeded-game.ts`。`SandboxRunner.runOne` 在给出 raw seed 时用派生清单设置两副牌 `shuffleSeed` 与 `randomSeed`；`batch-runner` 对每个局的 raw seed 先算一次清单，同一份清单既用于构造引擎初始状态，也写进 trace 与 summary，避免记录值与实际值漂移。

门控搜索的随机源改为 `search` 域：`PlanPlayerIO` 接受 batch 传入的 `searchSeed`（缺省从 `trace.seed` 的 `search` 域派生），不再读 `GameState.iterators.random` 的当前值。显式 `searchGate.seed` 仍按每决策点 `+1` 的历史口径递增。

`NN` 与 `random` 对手使用本侧 `policy` 域（`seeds.policy[oppSide]`），不再直接复用对局 raw seed。

策略与 MCTS 选择也纳入同一派生清单。`BaselinePolicy` 接受 `policySeed` / `rng`（`setPolicySeed` 可后注入），`temperatureSample` 与缺少 `candidate_id` 时的兜底 id 都走该 RNG；`MctsPolicy` 接受 `mctsSeed` / `mctsRng`（`setSearchSeed` 可后注入），其 `selectBest` 的温度采样走该 RNG。`MctsConfig` 同样接受 `seed` / `rng`。`PolicyPlayerIO` 接受 `seedDerivation`：给出时按本侧注入 `derivedSeeds.policy[side]` 与 `derivedSeeds.search`；也接受显式的 `policySeed` / `searchSeed` 覆盖。批跑的基线对手与 ISMCTS benchmark 的基线侧都传入清单。

## 非复现默认（不是 seeded contract）

旧 API 的默认路径刻意保持非确定：`ismctsSearch` 未传 `seed` 时用 `Date.now()` 播种 LCG；`randomizeUnknowns` 未传 `rng` 时同样从 `Date.now()` 取种子；`BaselinePolicy` / `MctsPolicy` 未传 seed/rng 时回退 `Math.random()`。这些路径是**非复现模式**，不能当作 seeded contract，也不能用它们来声称同 seed 可复现。只有显式传入 seed/rng（或传入派生清单）时，才进入本页定义的确定性契约；显式 seed 必须保证同 seed 同输出。

三个 ISMCTS 自对弈入口都改为把两副牌的 `shuffleSeed` 放进 `DeckConfig`、把 `randomSeed` 放进初始状态配置，并让搜索都走 `search` 域：`packages/gi-agent/src/mcts/cli/run-ismcts-self-play.ts`、`run-ismcts-self-play-worker.ts` 与 `run-ismcts-gen-vs-gen.ts`；`run-ismcts-benchmark.ts` 同样修正。self-play 与 gen-vs-gen 需要两侧独立搜索流时，用 `derivedSeeds.search` 加物理侧固定 XOR（0x1111 / 0x2222）分离，并在产物记录 `search_seed_scheme` / `search_seed_base` / `side_search_seeds`；`policy` 域只给 Baseline / Random / NN 策略玩家，不用于 ISMCTS。

## 产物字段

`plan_trace.json` 在顶层记录 `deriveVersion` 与 `derivedSeeds`（完整清单）。`summary.json` 在顶层记录 `deriveVersion`，并在 `perGame[]` 的每一行记录该局的 `deriveVersion` 与 `derivedSeeds`。旧产物没有这些键，读侧按“未记录”处理，不推断、不补默认值。

gen-vs-gen 的决策捕获文件把 raw seed 记为 `raw_seed`，并附 `derive_version`、`seed_derivation` 清单、`search_seed_scheme`、`search_seed_base` 与 `side_search_seeds: { new, old }`。后三项是域核对点：两侧搜索种子必须等于 `search` 基准按各自物理侧 XOR 的结果，`policy` 域只出现在清单里供策略玩家使用。`deriveVersion` 相同的两批产物可以按同 raw seed 核对开局；版本不同的两批不能按种子配对。

锦标赛导出（`tournament-export`）在 tree-bench 的逐局行上保留 `seed`、`seedCluster`、`matchup`、`planSide` 与 `period`。`seedCluster` 来自 `seed-clusters/1` 显式清单：清单把跨 pair/cell 的同一 seed 抽样单元（seed 槽位）对应的不同 raw seed 归为一簇；簇内 raw seed 不同，表示同一抽样单元在不同 cell 的落点，不是逐字节相同的随机流。未给清单时每局是 `seed:<seed>` 单例簇。legacy 路径的 seedBase 含 pairName / round，seed-pools 路径从 V_r 的显式清单按批切片；两条路径的同局号都不代表同 seed，消费侧不得按局号、seedBase 结构或切片顺序推断簇。评级侧口径见 [锦标赛与评级](../contracts/tournament-rating.md)。

## 同种子配对的范围

同 raw seed、同 `deriveVersion`、同牌表与同对局配置的两局，骰流与两副牌的初始顺序逐字节一致，因此开局段（起手、首回合的骰面与抽牌顺序）可配对。整局事件不对齐：不同计划或策略会以不同次数消耗引擎骰流，消耗次数一旦分叉，后续抽样就不同步；洗牌只决定初始牌序，不约束之后的随机消费。产物与实验报告只能声称开局段配对，不能声称整局事件逐点对齐。

## 种子池归属（独立层）

raw seed 只是局标识；它属于证据、评级还是封存，由 `seed-pools/1` 显式配置决定，不属于派生算法本身。池层同时记录每个 raw seed 的完整派生清单，跨池检查原始值与派生值碰撞，并固定轮换 `E_r = V_{r-1}`。启用池时，锦标赛对局用显式 `seeds` 清单（按批从 V_r 切片）而不是 seedBase 梯，`plan:batch` 的 trace/summary/perGame 写 `seedPool`（pool/deriveVersion/frozenAt）；reflect 证据按 E_r 核对。H 的读取必须绑定 final-analysis 记录。没有池字段的旧产物只表示未记录，不能反推归属。池 schema、访问矩阵与 H 一次性记录见 [种子池与最终分析](../contracts/seed-pools.md)。

## 兼容断点

- `randomSeed: 0` 与越界种子现在在 `createInitialState` 直接报错，旧对局若依赖 0 不能再原样重放。
- 旧顺序 `randomSeed = seed`、`shuffleSeed = seed + 1 / seed + 2` 已移除；同一 raw seed 在新版本产出的骰流与牌序与旧版本不同。
- `deriveVersion` 变化（算法、编码、域或范围变化）是配对边界：新批次不能按 seed 与旧批次逐局比较。
- 旧产物缺少 `deriveVersion` / `derivedSeeds` 时只表示未记录，不能反推其派生版本。
- 未传 seed/rng 的旧 API 默认仍是 `Math.random()` / `Date.now()` 的非复现模式；本批只保证显式 seed 路径的确定性，不把默认路径升级成 seeded contract。

## 测试

`packages/core/__tests__/random.test.ts` 固定算法与编码的已知输出、合法范围、相邻 raw seed 不复用任一路派生值、域独立性、碰撞重派生与跨局碰撞审计，以及 `createInitialState` 的 seed 0 / 越界拒绝与默认非零。`packages/gi-agent/src/sandbox/seeded-game.test.ts` 用真实引擎验证两副牌不共用牌序、相邻 raw seed 不复用牌序、同 raw seed 可复现。`packages/gi-agent/src/runtime/policy/baseline-policy.test.ts` 固定 `policySeed` 下 temperature 采样与 candidate id 兜底的确定性及 `PolicyPlayerIO` 注入；`packages/gi-agent/src/mcts/mcts.test.ts` 固定 `MctsConfig.seed/rng` 下同 seed 同搜索动作。`packages/gi-agent/src/mcts/cli/run-ismcts-self-play.test.ts` 固定 ISMCTS 入口的真实种子接线。

## 相关记录

设计动机与缺陷读数见 [跨模型 plan 锦标赛的随机性采样与泛化性测量](../records/proposed/testing/2026-10-31-tournament-randomness-sampling-and-generalization.md)；G1 仍待后续批次。种子池、H 一次性记录与冻结 plan 重跑的落地记录见 [种子池隔离、H 一次性最终分析与冻结 plan 重跑](../records/implemented/testing/2026-11-04-tournament-seed-pools-and-frozen-rerun.md)；G3 描述性读数与 Glicko seed-cluster bootstrap 见 [G3 描述性 seed 稳健性与 Glicko seed-cluster bootstrap](../records/implemented/testing/2026-11-04-tournament-g3-glicko-seed-cluster.md)。
