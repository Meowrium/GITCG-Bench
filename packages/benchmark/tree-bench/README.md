# tree-bench

七圣召唤(Genius Invokation TCG)模型对战的赛后分析工具包:一次锦标赛结束后,产出

1. **Glicko-2 排行榜** —— 主评分(µ ± φ),与 PTCG-Bench 同一算法、同一初始化
2. **配对胜率 heatmap** —— 暴露克制关系(冷色 = 行选手更强)
3. **Spinning-top 结构诊断** —— 传递/循环分解 + Nash averaging + 响应图聚类,
   回答"这个榜哪里可信、哪里是循环噪声"

纯 TypeScript、零运行时依赖(heatmap 为手写 SVG)。

## 用法

在 `packages/benchmark` 下:

```bash
# 跑内置合成数据(3 个循环选手 + 2 个尖塔选手)演示
pnpm analyze:demo

# 分析真实对局
pnpm analyze --input path/to/results.json [--out <dir>] [--bootstrap 200] [--glicko-bootstrap 500] [--eps 0] [--raw-edges]
```

- `--bootstrap <n>`:spinning-top 的 bootstrap 重采样次数(默认 200,`0` 关闭)
- `--glicko-bootstrap <n>`:Glicko-2 seed-cluster bootstrap 次数(默认 500,`0` 关闭;1–49 视为不足并报 n/a,不输出 CI;与 `--bootstrap` 独立)
- `--eps <x>`:响应图判边的额外绝对余量(默认 0)
- `--raw-edges`:关闭显著性检验,退化为裸 `A[i][j] > 0.5 + eps` 判边(不推荐,易把噪声当循环)
- `--seed <n>`:两条 bootstrap 的随机种子(默认 42)
- `--dense-subset <minGamesPerPair>`:稀疏池下,spinning-top 分解只在稠密子锦标赛上做
  ——保留"与其余入选选手每对都 ≥ n 局"的最大子集(贪心剔除),`spin-top.json` 记
  `usedSubset: {threshold, players}`;默认 0 = 不过滤(Glicko/heatmap 始终用全体选手)
- `--generation <n>`:只保留两侧都属于该代的对局;默认用全代输入池

输出到 `tree-bench/out/`(已 gitignore):

| 文件 | 内容 |
|---|---|
| `ratings.json` | Glicko-2 最终评分 + W/L/D |
| `ratings-history.json` | 每 period 更新后全体已进池选手的 `{id, mu, phi, sigma}`(末态与 `ratings.json` 一致) |
| `glicko-bootstrap.json` | Glicko-2 seed-cluster bootstrap:每 replicate 从初始评级重放全部 period;逐选手给 φ/±2φ 与 seed 抽样 CI,两者分栏;replicates<50 时 status=n/a 且不输出 CI |
| `seed-robustness.json` | G3 描述性 seed 曲线 + 按 matchup/seat 分层的 q10/q90、样本量、n/a 与 MDE80 |
| `heatmap.svg` | 配对胜率热图(浏览器直接打开) |
| `heatmap.json` | 胜率矩阵 + 逐格对局数 `gamesMatrix` + `coverage {pairsTotal, pairsPlayed, ratio}` + 逐对统计;无对局格计算层仍填 0.5,以 `gamesMatrix===0` 区分 |
| `spin-top.json` | 分解、Nash averaging、聚类、bootstrap 区间(`--dense-subset` 时附 `usedSubset`);它的 bootstrap 不是 Glicko 区间 |

## matplotlib 绘图(plots/)

`plots/plot_*.py` 把上述 JSON 画成五张图(300dpi PNG,图内英文;依赖仅 matplotlib,
用 [uv](https://docs.astral.sh/uv/) 运行,缺输入文件时报错列出全部缺名):

```bash
uv run plots/plot_trajectory.py    --data out/ratings-history.json --out out/plots
uv run plots/plot_improvement.py   --data <results.json> --ratings-history out/ratings-history.json --out out/plots
uv run plots/plot_heatmap.py       --data out/heatmap.json --out out/plots          # 全史 by-model
uv run plots/plot_heatmap_deck.py  --data out/heatmap.json --out out/plots          # by-model-deck 仅最新代
uv run plots/plot_spintop.py       --data out/spin-top.json --out out/plots
```

| 图 | 文件 | 要点 |
|---|---|---|
| 排位轨迹 | `trajectory.png` | 每模型一条 µ 曲线 + ±2φ 置信带;新代进池竖虚线 |
| 迭代增益 | `improvement.png` | X@r vs X@(r-1) 聚合胜率 ±bootstrap CI;50% 基准线 |
| 全史热图 | `heatmap-full.png` | 模型×代际块排序;n=0 格灰底 hatch;格注 n;>40 选手去标签 |
| 卡组热图 | `heatmap-deck-latest.png` | by-model-deck 仅最新代;同上灰底规则 |
| 结构诊断 | `spintop-summary.png` | 传递/循环占比条形 + Nash averaging 条形 + 团块成员表 |

## 输入格式

`results.json` 为对局数组:

```json
[
  { "p1": "agent-a", "p2": "agent-b", "winner": "p1", "period": 0,
    "seed": 101, "seedCluster": "c0", "matchup": "v6.3:0-vs-1", "planSide": 0 },
  { "p1": "agent-a", "p2": "agent-c", "winner": "draw", "period": 0 },
  ...
]
```

- `winner`: `"p1" | "p2" | "draw"`(也接受 `"result": "win"|"loss"|"draw"`,相对 p1)
- `period`(可选):同一期内的对局合并为一个 Glicko-2 rating period;
  默认全部视为一期。建议一批(如 5 局)为一个 period,与 PTCG-Bench 一致。
- `seed` / `seedCluster` / `matchup` / `planSide`(可选,增量):原始局种子、显式 seed 簇、卡组对位、plan 侧执舵侧;旧输入没有它们仍可评级,依赖 seed 的两个读数报 n/a。
- 不允许自对局(p1 === p2)。

## 种子相关读数

- **`seedCluster` 必须由导出侧显式给出**:同簇的局属于同一 seed 抽样单元,bootstrap 整簇重采样;令牌式 `seed:<seed>` 只是缺省单例簇,不是按局号推断的簇。legacy seedBase 与 seed-pools 的 V_r 切片都不保证同局号同 seed。
- **Glicko-2 φ/±2φ 与 seed 抽样 CI 是两个量**:φ 是模型对单个评分的 rating deviation,`glicko-bootstrap.json` 的 `seedClusterCI` 才是换 seed 时的抽样区间,两者不得互相替代。
- **G3 只做描述性读数**:以每行 `p1` 为读数侧(与 tournament-export 的 plan 侧一致),给逐 seed 曲线与按 matchup/seat 的 q10/q90、样本量、n/a;不估计方差成分、不声称实力稳定、不做 μ−λσ 排名,也不用 K<32 一类硬门槛隐藏点估计。
- **每 seed 一局时逐 seed 胜率退化为 0 / 0.5 / 1**:`seed-robustness.json` 用 `degenerate` 与 `degenerateNote` 明示;q10/q90 往往只是端点近邻。
- **MDE80 是提示量**:`power.insufficientVsChance` 看单臂对 0.5,`power.insufficientBetweenEqualPlans` 看两个等样本臂;`power.insufficient` 是两者的并集,两臂不可分辨时即使单臂达标也不得标为可分辨。描述性点估计与样本量仍如实给出。

## 解读指南

- **传递占比高(≥80%)**:榜单整体可信,可直接按 Glicko-2 排序。
- **传递占比低 / bootstrap 区间宽**:循环或噪声主导,只信 `spire`(尖塔)排序,
  循环团块 `{...}` 内部不可排序。
- **每对少于 ~20 局时**:分解与评分受二项噪声影响大,务必看 bootstrap 区间
  (Bertrand et al. 2023:有限样本会把噪声误判成循环)。
- **共同随机数(CRN)只降方差**:跨组用同一 seedCluster 可配对,但独立 seed 的对照仍是有效比较;CRN 不是组间可比性的必要条件,也不能把 spinning-top 的区间当 Glicko CI。

## 参考

- Glickman (2012) *Example of the Glicko-2 system* — glicko.net/glicko/glicko2.pdf
- Balduzzi et al. (2019) *Open-ended Learning in Symmetric Zero-sum Games* — arXiv:1901.08106
- Czarnecki et al. (2020) *Real World Games Look Like Spinning Tops* — arXiv:2004.09468
- Bertrand et al. (2023) *On the Limitations of the Elo...* — arXiv:2305.15234
- PTCG-Bench (2026) *Can LLM Agents Master Pokémon Trading Card Game?* — arXiv:2605.29653
