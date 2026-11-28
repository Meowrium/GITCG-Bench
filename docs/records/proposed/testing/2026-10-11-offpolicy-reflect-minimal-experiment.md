# Agent Note: R1 最小实证：off-policy replay 注入 reflect 的效果探针（零代码改动版）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态：实施方案（可直接执行）** · 日期：2026-10-11 · 性质：过程层探针实验；**只产出过程读数，不做强度裁决**
>
> 上游依据：
> - `2026-10-11-aahl-aligned-improvements.md` §2（改造项 R1 的正式定义与风险清单）
> - arXiv:2610.12341（AAArena/AHL）§4.5：off-policy replay 可破平台期（Miracle on-policy 卡 rank 26 → off-policy rank 15）；笔记 `packages/gitcg-theory/paper-scout/papers/llm-gaming/2610.12341.md`
> - `../oracle-free-harness-metrics.md`（口径文档）§8 判读纪律：本实验全部读数是过程读数
> - 素材批次：`output/l1-integration-battles-20261010/`（base / budget / r1 三臂 × 20 局，同 seedBase=10000，alternateFirstPlayer）

## 0. 实验问题

**reflect 在拿到"他树在相同局面下的不同选择及其后果"（off-policy 证据）后，修订行为是否发生可观测的变化？**

具体观测三问：
1. 模型是否在思维链/verdicts 中**引用**注入的 off-policy 证据？（通道是否被使用）
2. 产出的 ops / 最终树是否与不注入时**不同**？（通道是否有因果效应）
3. 修订质量的过程指标（lint findings、claim 可解析率、写入文件完整性）是否变化？

**明确不问**：修订后强度是否提升（那是 `plan:gate` 的事，本实验不跑、不暗示）。

## 1. 为什么这个批次是理想的 off-policy 素材

l1-integration-battles-20261010 的三臂共享同一 seedBase ⇒ **同 seed 局的开局状态逐字节相同**，首个分歧点之后的走向才不同。这意味着：

- "他树在同一个局面做了什么"是**精确可比的**，不需要状态对齐启发式（不像跨批次素材）；
- budget 臂是一个**已知的坏树**（5.0% 胜率，budget 闸含义错位），其 trace 提供"错误选择 + 失败后果"的负例；r1 臂是修订后的树，提供正例旁证；
- 三臂结果已知（base 12W/8L、budget 1W/19L、r1 12W/8L），注入材料的"正确答案"是已知的 ⇒ 可以检验模型是否被证据推向已知正确的方向（删 budget 类结论）。

## 2. 实验设计（两臂对照）

| 臂 | reflect 调用差异 |
|---|---|
| **control** | 不加 `--note-file`（或加一条中性占位注记，见 §5 可选精化） |
| **treatment** | `--note-file <offpolicy-note.md>`，内容 = §3 的 off-policy 分歧摘要 |

两臂**其余条件逐项相同**：同一 `--run-dir`、同一 `--side`、同一模型与端点、同一 `--temperature`、`--turns`、`--max-tokens`、`--thinking-effort`、同一 plan 底稿（planId 一致断言由 reflect 自带）。

**基准 run-dir**：`output/l1-integration-battles-20261010/batches/base`（内含 `plan.side0.json` + 20 局 trace），`--side 0`。

**复跑次数**：LLM 单次抽样噪声大，每臂 **≥3 次**（改 seed 或仅靠采样随机性均可，记录 `plan.sampling` 溯源键）。若 3 次两臂无可见差异，要么通道无效、要么需要更大 n——按 §6 判读。

**输出目录约定**（与既有批次同构）：

```
output/offpolicy-reflect-probe-20261011/
├── notes/offpolicy-divergence.md        # §3 生成的注入材料
├── control/run1..3/                     # 每跑一次 plan:reflect 的 <out> 系列
├── treatment/run1..3/
└── REPORT.md                            # §6 的判读结论
```

## 3. 注入材料生成（off-policy 分歧摘要）

**通道选择**：用 reflect 既有的 `--note-file`（2026-09-10 起生效，注入首轮 user 消息 `# Operator-injected notes` 段，标注为建议性证据）。**零代码改动**，这正是本实验"最小"的含义。

**内容规格**（用一个 ad-hoc gnx 脚本生成，脚本本身也是交付物，落 `output/offpolicy-reflect-probe-20261011/scripts/`）：

1. 读取 `batches/base`、`batches/budget`、`batches/r1` 三臂每局的 `plan_trace.json`；
2. 逐 seed 对齐（同 `game-XXXX` 即同 seed），按 `(actionCase, cardDefId, targetDefId, skillDefId, discardDefId)` 逐点比对 base vs budget、base vs r1 的决策序列；
3. 对每个**分歧点**输出一行：局号 / seq / round / digest 快照行（trace 自带）/ base 的选择（规则号+动作）/ 他树的选择（规则号或 fallback+动作）/ 该局最终结果（三臂各自胜负）；
4. **取舍纪律**：只收每臂每局**前 2 个分歧点**（首分歧最有因果意义，其后是级联），全局按"该局胜负臂间不同"优先排序，总量控制在 **≤30 行 / ≤6KB**——token 预算纪律来自 AAArena 附录 D（单游戏 16M–284M token 的教训：dense ≠ 无界）；
5. **只写观测，不写结论**：不说"budget 是错的"，只写"budget 树在此点选了 X，该局最终负"。结论留给被测模型自己推，否则实验测的是"照抄答案"而不是"利用 off-policy 证据"。

**视角校验（必须做）**：注入材料的 digest 行直接来自 trace 原文，其视角是该局执舵侧（`trace.side`）。reflect 读 `--side 0` 的 base 臂，seat1 局的 trace 视角与 planSide=0 一致（都是同一棵树在执舵），**但生成脚本必须断言每行 digest 的 `our active` 一侧确实是被反思的树**——用 `plan_trace.json` 的 `side` 键与 `summary.json` 交叉核对。既往视角反转事故的修复口径见口径文档 §10.30（`perspective.ts`）；本实验手写脚本不走该模块，所以要人工抽查 ≥5 行。

**注入验证**：每次 reflect 跑完后，grep `<out>.prompt.txt` 确认 `# Operator-injected notes` 段存在且内容完整（`--note-file` 是原文注入，截断即事故）。

## 4. 执行命令（PowerShell，在 `packages/gi-agent/` 下）

```powershell
# control（重复 3 次，out 分别为 control/run1..3）
pnpm run plan:reflect `
  --run-dir ./output/l1-integration-battles-20261010/batches/base `
  --side 0 `
  --out ./output/offpolicy-reflect-probe-20261011/control/run1/plan.c1.json

# treatment（重复 3 次）
pnpm run plan:reflect `
  --run-dir ./output/l1-integration-battles-20261010/batches/base `
  --side 0 `
  --note-file ./output/offpolicy-reflect-probe-20261011/notes/offpolicy-divergence.md `
  --out ./output/offpolicy-reflect-probe-20261011/treatment/run1/plan.t1.json
```

**旗标纪律**：两臂旗标逐项相同；**不开** `--strength-gate`（本实验不做强度读数，开了只会烧对局预算）；`--patch` / `--turns` 取与原 r1 reflect 相同值（`--turns 4 --patch`）以便与历史产物对照，但若仅为降本也可 `--turns 2`——**两臂一致即可，且要在 REPORT.md 里记录偏离**。`--evidence` 保持默认 `oracle`（base 臂目录有 oracle 产物时）；若报缺产物，两臂都改 `--evidence engine-only`。

## 5. 可选精化（视首轮结果决定是否做）

- **中性占位 control**：control 臂也加 `--note-file`，内容是与本 matchup 无关的一般性对局建议（等长度），隔离"note 通道本身的存在"与"off-policy 内容"两个变量；
- **盲评**：把两臂的 `reflection.json` 打乱后交给另一个模型/人工，按 §6 评分表盲评，避免评审者被臂标签锚定；
- **负对照**：注入**打乱局号**的分歧摘要（证据与局面错位），检验模型是否会盲目采信注入材料——这是通道安全性读数，与 R1 正式实施时的"注入材料质量闸"直接相关。

## 6. 判读（全部是过程读数）

**采集的机械读数**（两臂各 3 次，逐run）：

| 读数 | 来源 | 判据 |
|---|---|---|
| 证据引用率 | `<out>.reasoning.jsonl` / transcript grep 注入材料中的局号/seq 标记 | treatment > 0 是通道有效的必要条件 |
| 产物差异 | `plan.c*.json` vs `plan.t*.json` 的规则级 diff | 0 diff ⇒ 通道无因果效应 |
| claim 可解析率 | `<out>.replay-report.json` 的 `patches[].meshClaims` / `resultClaims` | 对照既往 27/27 unparsable 的参照读数 |
| lint / 协议健康 | `<out>.harness.json` 的 issueHistogram / protocolErrors / overwrittenAppliedOps | 注入不得恶化协议健康 |
| 写入文件完整性 | 对照 OBSERVATIONS §5.6 的"施工清单→写入文件"对账法 | treatment 是否更少漏项 |

**结论形式**（写进 REPORT.md，三选一）：
- **阳性**：treatment 的修订方向与已知正确答案（budget 类判定错位需移除）一致率显著高于 control，且证据引用率 >0 ⇒ R1 值得正式实现（见 `2026-10-11-aahl-aligned-improvements.md` §2 的完整版：专用注入段 + 摘要器 + 视角安全渲染 + 质量闸）；
- **阴性**：两臂无可分辨差异 ⇒ 记录"note 通道的 off-policy 注入在该规模下无效"，检查是材料问题（§3 的摘要太薄）还是通道问题（模型不读 notes 段），再决定是否加投；
- **安全事故**：负对照臂被盲目采信 / 注入后协议健康恶化 ⇒ R1 正式实现必须先做注入材料质量闸。

**纪律重申**：本实验任何读数都**不构成**"off-policy 注入使树更强"的证据；强度问题只在 R1 正式落地后经 `plan:gate`（N≥20、配对、冻结对手、多种子）回答。

## 7. 已知坑位清单（实施前自查）

1. **视角**：§3 第 4 条的抽查不可省（既往事故口径 §10.30）；
2. **版本**：三臂同为 v6.3.0，若换素材批次必须核对 `summary.gameVersion` 与计划版本一致，否则按 `--force` 既有降级规则处理并在 REPORT 记录；
3. **planId**：单 run-dir 时 reflect 无交叉断言问题；若后续扩展多 run-dir，注意同 planId 断言（口径文档 §5）；
4. **token 上限**：注入材料 ≤6KB 是硬上限，超了先砍行数不是扩预算；
5. **座次**：本批 side 是 seed 奇偶的确定性函数（OBSERVATIONS §4.2），摘要脚本不要尝试"同 seed 不同座次"对齐（不存在）；seatPairs 产物（fix4 之后批次）才支持；
6. **复现性**：所有中间产物（生成脚本、note 原文、prompt.txt、reasoning.jsonl）全部留在实验目录，REPORT.md 的每条结论给出可重算的出处行。
