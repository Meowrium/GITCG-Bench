# Agent Note: 决策精度攻坚：进度与待办（2026-09-17）

Status: proposed —— 提案（待评审/挂起/未实施）；P5 记录层迁移自 `packages/gi-agent/docs/plans/`

> **状态**：暂停在「标记注入 A/B 未通过预注册判据」这一节点，等待"继续加提示词 / 转选择器"的路线决策。
> **阅读顺序**：§1 硬结论 → §5 待办 → §3 代码现状 → §7 重跑命令。
> **本线起点**：分析现有决策网（GamePlanV1/V2 规则树）判断精度为何粗、"实际对战时容易资源浪费或打不出预期的上限"，
> 并判定病根是**提示词引导不足**还是**管线固有缺陷**。所有结论均落在 `output/` 下的报告里，本文只是索引 + 现状 + 待办。

---

## 1. 硬结论（按"可信度"排序，均可追溯到具体产物）

### 1.1 测量层：当前评估协议本身是首要瓶颈

| 事实 | 证据 |
|---|---|
| **单棵树 × 32 局的臂间差里 ±15pp 全是噪声**：同树镜像 null 在 8 个校准批上给出 46.9 / 50.0 / 50.0 / 53.1 / 53.1 / 62.5 / 65.6 / **78.1%**（极差 31.2pp） | `output/decision-discipline-split-20260917/REPORT.md` §0.1/§1 |
| 因此上一轮 bundle 的"d7 +59pp"主要是 null 偏置；按同 seedBase null 重读 = d1 **−18.8/−18.7/−28.1pp**（稳健伤害）、d7 **+37.5/+3.2/+15.6pp**（不稳） | `output/decision-discipline-ab-20260917/REPORT.md` §11（事后校准） |
| **树级方差 > 提示词效应**：同一提示词仅换 author seed 的 3 棵树，ΔWR 极差 d1 **25–66pp**、d7 **51–200pp**；而臂均值差只有 **20–36pp** | `output/decision-discipline-variance-20260917/REPORT.md` §0.1 |
| 协议 v2（双向角色互换配对）的 null 自证通过：d1 恰 **50.0%**（16-16-0 ×2）；但 **d7 镜像对局是平局黑洞**（null 100%/94% 平局）⇒ d7 必须把平局率单列 | 同上 §0.2 |
| 要分辨 20pp 的臂间差需 **≈43 棵树/臂**（K=3 时 MDE ≈ 50–70pp） | 同上 §5 |
| **同提示词 best-of-3 选择的期望增益 ≈ +28pp**（≈0.85·sdTree），大于目前观测到的任何提示词效应 | 同上 §0.4 |

### 1.2 机制层：缺陷定位清楚，且是**可机检**的

| 事实 | 证据 |
|---|---|
| 宵宫 `焰硝庭火舞`（13052，`.noEnergy()` 无伤害挂状态技能）会被**通用 `elemental_skill` 规则**反复匹配：控制臂树上 91 次施放 / **76 次零效果**（占全部技能动作 29.5%，单局最多 9 次） | `decision-discipline-ab-20260917/REPORT.md` §0.2 |
| 同类守卫会**退化成失效的区块作用域**：模型写 `plan.turnFlag.*` / `self.skillUsedThisTurn`（换手即清零），而不是 `hasStatus` ⇒ `idem` 单条款不但没止住，反而更差（32 局 359 次施放 / 311 次零效果） | `decision-discipline-split-20260917/REPORT.md` §0.3 |
| 提示词条款**不是可加性积木**：bundle 修改把 6 棵处理树的 `phases` 全部抹掉（0 条 phase 规则 vs 控制臂 2–5 条）⇒ 必须单变量、分卡组验证 | `decision-discipline-ab-20260917/REPORT.md` §0.4 |
| 管线固有缺陷（与提示词无关）：`fallback:"conservative"` ≡ `declare_end`（第二腿是死代码）；`actionsTakenThisTurn`/`turnFlag`/`lastActionCase`/`skillUsedThisTurn` 换手即清零（区块作用域）；tie-break = 最大预览伤害 + 同分给 `prefer_reaction` +0.5；`kills`/`damage_min` 对全部对手角色求和且**不绑定 `target`**；层序 = 所有 Single 规则先于所有 General（与 priority 数值无关） | `output/nn-anchor-8deck-20260916/analysis/audit/PIPELINE-LIMITS.md` |
| 93.3% 的 NN-oracle 分歧属**作者侧可修**（A 类），B 类 = 0；已部署 r4 树 ≈ 初稿（92.8% 规则体 r0→r4 未变）⇒ "反思回路没有把收益保住" | `output/nn-anchor-8deck-20260916/analysis/audit/{DECISION-PRECISION-AUDIT,ORACLE-REACHABILITY,VERIFICATION}.md` |
| 牌表详情缺 6 类数据派生事实，并顺手抓到 **`#<skill defId>` 指错技能**的真 bug（莱欧斯利爆发指到**被动** 11116、夏沃蕾战技指到同名子技能 13135）；错 id 存在 ⇒ `validate` 的存在性检查抓不住 | `output/decision-discipline-variance-20260917/MARKER-AUDIT.md` §2 |

### 1.3 干预层：三条路都试过，没有一条靠"加提示词"复现收益

| 干预 | 结果 | 产物 |
|---|---|---|
| ① 决策纪律**捆绑包**（7+2 条款） | 过程目标全达成（coverage +9~16pp、fallback −10~16pp、13052 零效果 76→0），但强度：d1 稳健受害、d7 增益逐代衰减；副作用 = 丢 phases | `decision-discipline-ab-20260917/REPORT.md` |
| ② **单条款拆分**（endchk/idem/candsem/econ/layers/phases） | 没有任何单条款复现 bundle 的行为修复；`endchk` 在 d7 灾难性（相对 null −46.9/−68.8pp）；**`econ,phases` 是唯一"不伤任何一侧"的条款**（d1 +6.3pp / d7 ±0.0pp），但未证明收益 | `decision-discipline-split-20260917/REPORT.md` |
| ③ **牌表标记注入**（6 类标记 + id 修复，`--deck-detail-markers on/off`） | 预注册判据**两条都没达标**：d1 −27.1pp（MDE 59.6pp，sdTree 反而 4.8× 更大）、d7 +9.4pp（MDE 70pp）；**d7 六棵树里四棵照旧把 13052 刷成主要行动（97% 零收益），on 臂 2/3、off 臂同样 2/3**；干净的树各拿 +81.2/+59.4pp ⇒ **决定胜负的是"抽到哪棵树"** | `decision-discipline-markers-ab-20260917/REPORT.md` |

**路线判读（我的建议，待你确认）**：信息已经到位（标记把零充能/零伤害/每回合上限写成了机读事实），模型仍写出刷子规则 ⇒
**继续加提示词的边际收益已接近 0，应当转向"多候选 + 度量筛选"**（§5 P1-2），并把「零收益施放率」做成一等指标（比胜率噪声小一个量级：n≈200–750 次施放/树 vs 64 配对槽）。

---

## 2. 时间线与产出

```
① 审计（2026-09-16/17）        output/nn-anchor-8deck-20260916/analysis/audit/{6 份}.md
      ↓ 结论：92.8% 规则体初稿即终稿；93.3% 分歧作者侧可修；管线 6 处硬缺陷
② bundle A/B + null 校准        output/decision-discipline-ab-20260917/{DESIGN,REPORT,VERIFICATION-AB}.md
      ↓ 结论：噪声底 ±15pp，单树协议不可用
③ 单条款拆分 A/B                output/decision-discipline-split-20260917/{DESIGN,REPORT}.md
      ↓ 结论：无条款可采；发现 13052 病理 + turnFlag 退化
④ 协议 v2（双向配对 + 树级方差） output/decision-discipline-variance-20260917/{DESIGN,REPORT,MARKER-AUDIT}.md
      ↓ 结论：树级方差 > 提示词效应；建议转"多候选+选择"；顺带产出标记漏标审计
⑤ 标记注入 + id 修复             src/.../cli/deck-detail.ts 等（见 §3）
      ↓ 机检：mon 臂 prompt 多出 1.7–1.9KB 标记，off 臂 0 标记
⑥ 标记 A/B（协议 v2 复用）       output/decision-discipline-markers-ab-20260917/{DESIGN,REPORT}.md
      ↓ 结论：预注册判据未通过；**并抓到零收益判据的符号 bug**（见 §6）
—— 当前停在这里 ——
```

另有一份给下游因果建模用的提取文档：`output/decision-discipline-causal-extraction-20260917.md`（逐条回算，不抄报告）。

---

## 3. 代码现状（本线引入的开关与文件）

### 3.1 开关矩阵（**默认值 + 字节兼容性**）

| 开关 | 默认 | 含义 | 字节兼容性（可复现） |
|---|---|---|---|
| `--decision-discipline off\|on\|<clause,…>` | **off** | off = 今日形态**逐字节不变**；on = 原捆绑包（5 条）；`<clause,…>` = 单条款子集（`endchk\|idem\|candsem\|econ\|layers\|phases`） | 见 §3.3「sha 参照值怎么复核」（off 态 3 条 + on 态 3 条，`OFF_BASELINE`/`ON_BASELINE` 常量） |
| `--deck-detail-markers on\|off` | **on** | on = 注入 6 类数据派生标记；off = 关闭全部标记 | ⚠️ **off 已不再等于"修复前"**：id 映射修复在旗标之外（两臂都带），见 §6.5 |
| `--strategy-form v1\|v2` | v1 | v1 逐字节不变；v2 = intent 层 spec + 网状纪律 + 机械骨架段 | v1 参照值在 `plan-prompts.test.ts` |

### 3.2 文件清单（本线改动）

| 文件 | 变更 |
|---|---|
| `src/runtime/plan-oneshot/prompts/decision-discipline.{intro,endchk,idem,candsem,econ,layers}.md` | 由 `decision-discipline.md` 拆出的 6 个片段。**可复现断言（2026-09-17 重钉）**：全 6 条 `composeDecisionDiscipline([...DECISION_CLAUSE_ORDER])` ≡ 磁盘上 `[intro, ...六片段].join("\n\n")` ⇒ `sha16 = c7610536762bfdfe`（len 7671）；`on`（bundle 5 条，= 全 6 条去掉 `phases`）⇒ `sha16 = 7e3d1639f977e39b`（len 6504）。两条都由 `plan-prompts.test.ts` 的「decision-discipline 条款集（可复现参照值）」用例钉住。⚠️ 此前文档写的"拼接还原原 sha `972d7b7e…4ce1`"**不可复现**（拆分前文件从未进 git、已删除；现有片段在 `\n`/`\r\n` × 去尾/保留 × 有无尾换行 × 条款顺序的 16+ 组合下都得不到该值）——该断言已删除，改用上面的当前参照值 |
| `…/prompts/decision-discipline.phases.md` | 新增反条款（"不要为了省规则删掉 phase 结构"），**仅 opt-in**，不在 `on` 里 |
| `…/prompts/decision-discipline-reflect.md` | 反思侧片段（兜底位 = 覆盖漏洞；重复匹配 no-op 检查；修订预算排序） |
| `…/cli/plan-prompts.ts` | 条款合成器：`DecisionClause`/`DECISION_CLAUSE_ORDER`/`BUNDLE_CLAUSES`/`parseDecisionClauses`/`composeDecisionDiscipline`/`reflectDisciplineFor`；`buildVariant(..., decisionClauses)`；占位符 `@@DECISION_DISCIPLINE@@`、`@@DECISION_DISCIPLINE_REFLECT@@` |
| `…/prompts/author-system.md` | `@@SEQUENCE_ADVICE@@` 之后加 `@@DECISION_DISCIPLINE@@` |
| `…/prompts/reflect-system.md`、`reflect-system-engine-only.md` | 加 `@@DECISION_DISCIPLINE_REFLECT@@` |
| `…/cli/deck-detail.ts` | 标记实现：`skillMarkers`（能量/隐藏/**卡面基础伤害**）、`cardMarkers`（快慢/usage/**at most N/round**/持续/不可调和/**随宿主弃置**）、`characterMarkers`（**core tags**/specialEnergy）、**`skillIdsByCore`**（core 顶层技能过滤，修 id 错配）；`renderDeckDetail(..., markers, cardFace?)` |
| `…/cli/run-plan-author.ts` | `--decision-discipline`、`--deck-detail-markers` 解析；`cardFaceOf(version)` 记忆化；`describeDeckDetail` 透传卡面表（4 处）；`assetSkillIdsOf` 改用 `skillIdsByCore`；harness 模块 ctx 补 `cardFace` |
| `…/cli/run-plan-reflect.ts` | 条款集透传；模块 ctx 补 `cardFace` |
| `…/cli/modules.ts` | `ModuleResolverContext.{deckDetailMarkers,cardFace}`；`card_detail`/`character_detail` 同源标记 |
| `…/cli/deck-detail.test.ts` | +10 项：`skillIdsByCore` 三种情形、6 类标记、缺数据退化、`markers=false` 无标记段 |
| `…/cli/plan-prompts.test.ts` | +4 项（**2026-09-17 补**）：条款解析行为（off/on/子集/canonical 序/非法值报错）、拼装 ≡ 磁盘片段、**逐条款 sha16 参照值**、off 态隔离（默认 = 显式空集且不动既有参照值）。补这组测试的直接原因：§3.2 曾写下一个**不可复核**的历史 sha，而当时条款合成器**零测试覆盖** |
| `AGENTS.md`（gi-agent） | `plan:author` 行文档化两个新旗标与标记清单 |

### 3.3 sha 参照值怎么复核（三段命令，全部可复现）

```bash
cd packages/gi-agent

# ① 既有六条基线（off 态 3 + on 态 3）——测试直接断言常量，跑测试即复核
pnpm exec vitest run src/runtime/plan-oneshot/cli/plan-prompts.test.ts

# ② 打印当前值（与测试里的常量逐字对比）
pnpm exec gnx output/decision-discipline-markers-ab-20260917/tools/prompt-shas.ts
#   == off 态（compression off + sequence off，缺省 --decision-discipline）==
#     author             b9408395d19f46b9
#     reflectOracle      c37b81dcf06bd69c
#     reflectEngineOnly  eb80abba999dbd76
#   == on 态（compression on + sequence on，缺省 --decision-discipline）==
#     author             10082d04b1ad2fb7
#     reflectOracle      9f47ea4d4199160a
#     reflectEngineOnly  8c3ca35cdca8fdd7
#   == decision-discipline 条款集 ==
#     clause endchk 6b82251fc1097bdd / idem 3ccedf31ea62b98a / candsem 79264d25492e2a85
#            econ 02909acaf1b10895 / layers 8f7168b25ed1b34a / phases 78ee9ad32a467691
#     on(=bundle 5 条)  7e3d1639f977e39b   (len 6504)
#     all 6 clauses     c7610536762bfdfe   (len 7671)

# ③ 拼装 ≡ 磁盘片段（不依赖任何历史文件）
python -c "
import hashlib,io
o=['intro','endchk','idem','candsem','econ','layers']
t='\n\n'.join(io.open('src/runtime/plan-oneshot/prompts/decision-discipline.%s.md'%n,encoding='utf-8').read().rstrip('\n') for n in o)
print(hashlib.sha256(t.encode()).hexdigest(), len(t))"
#   → 7e3d1639f977e39b492e8724ff61140f2e25dfea4ee786313db2fd6a952a98a4 6504
```

**验证状态**：`vitest run .../{deck-detail,plan-prompts,modules}.test.ts` → **74 passed**（deck-detail 10 + plan-prompts 49 + modules 15）；`plan-oneshot` 全量 **856 passed**（首跑偶发 1 例 `run-plan-chain-stats.test.ts` 5s 超时——该用例实测 4.7s，余量仅 6%，见 P2-4；重跑全绿）；`tsc --noEmit` 本包 `src/` **0 错误**（其他包有预存错误）。

---

## 4. 实验产物索引

| 目录/文件 | 内容 |
|---|---|
| `output/nn-anchor-8deck-20260916/analysis/audit/` | ①审计六件：DECISION-PRECISION-AUDIT / PIPELINE-LIMITS / WASTE-METRICS / ORACLE-REACHABILITY / PROMPT-GAPS / VERIFICATION（+ json） |
| `output/decision-discipline-ab-20260917/` | ②bundle A/B（DESIGN/REPORT/VERIFICATION-AB）+ `tools/verify-parity.ts`、`tools/sha-bundle.ts` |
| `output/decision-discipline-split-20260917/` | ③单条款拆分（含 `tools/ndne2.ts` 的首次版本） |
| `output/decision-discipline-variance-20260917/` | ④协议 v2（DESIGN/REPORT）+ **MARKER-AUDIT.md** + `run.sh`/`author-*.sh`/`tools/{analyze.py,ndne2.ts,audit-fields.ts,audit-deckfacts.ts,render-markers.ts}` |
| `output/decision-discipline-markers-ab-20260917/` | ⑥标记 A/B（DESIGN/REPORT）+ 12 棵树与 prompt 全文 + 52 个批跑 + `tools/{analyze.py,tree-probe.py,ndne2.ts,ndne3.ts,noop.py,win-probe.ts}` |
| `output/decision-discipline-causal-extraction-20260917.md` | 给下游因果建模的逐条回算提取（**[recomputed]** 标记，469 行） |

---

## 5. 待办（按优先级；每条带验收标准）

### P0-1 文档同步（当前**零覆盖**）✅ 2026-09-17 完成

> **✅ 落点**：`packages/gi-agent/docs/oracle-free-harness-metrics.md` 新增 **§5.10**（`--decision-discipline` 条款集/占位符/可复现 sha 参照值）、**§5.11**（`--deck-detail-markers` 10 类标记清单 + "缺数据即逐字节退化" + 默认 on 决定与理由）、**§10.16**（零收益施放判据：符号约定 + join 口径 + 单步/三步窗口）——三样零覆盖已补齐，`grep` 可匹配到，后续实验口径引用该文档。

`packages/gi-agent/docs/oracle-free-harness-metrics.md` 里 **完全没有** 这三样（已 grep 核实）：
① `--decision-discipline` 条款集与占位符口径；② `--deck-detail-markers` 的 10 类标记清单与"缺数据即逐字节退化"约定；③ **零收益施放判据**（含符号约定与 join 口径，见 §6.1）。
**验收**：文档更新 + `grep` 能匹配到；后续实验口径引用它而非各自的 report。

### P0-2 用修正后的符号重算旧读数 ✅ 2026-09-17 完成

> **✅ 落点**：主产物 `output/decision-discipline-variance-20260917/NDNE-RECOUNT.md`（逐树修正前后对照 + 三式对照 + 复跑脚本 `tools/recount-all.sh`）。**裁定：「唯一 0% 的树 = d7 最稳赢家」仍成立**（econph t1 合并 0/395，其余 8 树 46.1–97.9%，断层更大）⇒ 按验收分支**未**加勘误块；`variance/REPORT.md` §3.1 加口径指针、`ab/REPORT.md` 新增 §12 勘误块（含一处与判据无关的计数错：`ev-ctrl-d7-r2` 的 13052 施放 67→**80**）。
> ⚠️ **归因更正**：本任务原前提"旧读数用符号写反的判据算的"**有误**——逐格复原证明 variance §3.1 / ab §3 旧读数出自**第三式**（`hpΔ==0 ∧ bdΔ==0 ∧ enΔ≤0`）；符号写反的真实污染面是 markers-ab 的 d1 读数。三式分案见 §6.1（已重写）与 metrics §10.16。

### P0-3 决定 `--deck-detail-markers` 的默认值并存档 ✅ 2026-09-17 完成

> **✅ 落点**：决定 = **默认保持 on**；一行理由（标记是事实正确性修复——能量/基础伤害等数据派生事实；A/B 预注册判据未通过属欠功率即 MDE 59.6–70pp vs 效应量未知，而非有害证据；`skillIdsByCore` 的 id 修复独立于旗标）已写入 `packages/gi-agent/AGENTS.md` 的 `plan:author` 行与 `packages/gi-agent/docs/oracle-free-harness-metrics.md` §5.11。默认值未改 ⇒ 无需调整字节参照值说明。

当前默认 **on**（标记是事实正确性修复，但 A/B 未证明胜率收益；id 映射修复独立于旗标）。
**验收**：一行决定 + 理由，写进 `AGENTS.md` 与 metrics 文档；若改默认需同步 `plan-prompts.test.ts` 之外的字节参照值说明。

### P1-1 协议 v3（让 15–20pp 可分辨）✅ 2026-09-18 完成（验收**达标**）

> **✅ 落点**：纯函数 `src/runtime/plan-oneshot/protocol-v3.ts`（55 单测：round-robin 调度 + 参考归属守卫 `guardArenaNodes`（未声明臂/同源臂/同 planId 三种机械拦截，修 §6.4）+ stall 表型 `classifyStall` + 配对读数（ΔWR=(W−L)/(W+L) 平局不进分母、decisive=0 ⇒ null）+ Bradley-Terry（平局 0.5 记分普通 BT，MM 迭代 + Fisher 信息 SE，不连通/零局数不给评级））+ 新 CLI `pnpm run plan:arena`（`cli/run-plan-arena.ts`，14 单测；`plan:select` 逐字节不变、契约冻结）。口径 = metrics **§10.18**；AGENTS.md 已补 `plan:arena` 行。
> **验收读数**（校准报告 `output/protocol-v3-calibration-20260918/REPORT.md`，8 arena / 600 局，全 `plan:batch` 无 LLM 确定性，独立 Python 对账逐格一致）：**15–20pp 可分辨 = 达标**——已知对 d7 econph.t1×t2 池化 n=364（K=2）⇒ se(θ)=0.1048、**MDE80 = 14.6pp ΔWR**、功效@15pp=82%/@20pp=97%；**镜像 null 精确零偏置**（n=104 恰 52-52-0，ΔWR=0、BT Δθ=0）；已知弱/强对方向量级全一致（d7 +64.3pp [55.8,71.5]；d1 +75.0pp [38.0,91.3]）。
> **两条方法论结论**（写进 §10.18）：① 抓到口径勘误——`ΔWR=2σ(θ)−1` ⇒ δ 法百分点系数是 **50·se 不是 25**，且 **MDE 判据必须建在 logit 尺度**（否则所需局数被放大 8 倍：176→~1400 局/方向）；② **同 seedBase + alternateFirstPlayer 的镜像 null 是恒等式（零方差）**，只能证零偏置、不能估噪声——v2 把镜像波动当"噪声底"在数学上不成立，噪声尺度改由跨 seedBase/block 离散验证（观测 rms vs 预测吻合，mean z²=0.80）。
> **设计含义**：「K≥8 棵树/臂」与「分辨 15–20pp」在局数预算内**不可兼得**（K=8 需 2464 局）⇒ 实践 = 小 K 高 n 锚定对出分辨力 + 大 K 低 n 池出排序（BT 桥接），不应用 round-robin 裁强度。遗留：镜像同 seedBase 重复对局未机械拦截（会低估 SE √2，本次设计规避）；0.5 记分在全平局配对上是"假信息"，必须与 stall/drawRate 并读（§10.18 已写明）。

① 参考对手改**第三臂**（如 `nn-anchor-8deck` 的部署树）或 **round-robin 参考**（消除"参考树属于被测臂"的量纲问题）；
② **平局做一等读数**：0.5 记分 + 单列"stall 表型"（d7 的镜像平局黑洞会让 3/6 棵树拿不到配对槽）；
③ **K ≥ 8–10 棵树/臂**，用 **Bradley-Terry / 配对矩阵**汇总，而不是只与单棵树比。
**验收**：在已知 null（同树自比）与已知弱/强对上复现 15–20pp 的分辨力（提交一份校准报告）。

### P1-2 best-of-K 选择器（本线最高 ROI 的下一步）✅ 2026-09-17 完成（验收**部分达标**）

> **✅ 落点**：纯函数选择器 `src/runtime/plan-oneshot/plan-select.ts`（主键 `noopShare` 升序 + 5pp 容忍带 + 次键 winRate 降序；**缺失/`casts<20` 不得当 0%**；32 单测）+ CLI `plan:select`（`cli/run-plan-select.ts`：候选 + 固定参考 + seedBase → 双向小批 → noopShare → top-1，只写 `--out`）+ 回测执行 `scripts/selector-backtest.ts` + 回测报告 `output/decision-discipline-variance-20260917/SELECTOR-BACKTEST.md`（块外验证：block-a 选 → block-b 评估，双向复本）。口径 = metrics §10.17。
> **验收读数**：≥+20pp **部分达标**——3/6 臂双向达标（d1 off +37.5/+33.3、d1 econph +41.7/+31.2、**d7 econph +26.4/+28.1**，后者是唯一双向达标的 noopShare 主键证据）；池化 a→b +29.4pp / b→a +16.8pp / 双向均 **+23.1pp**（理论 ≈ +28pp）；跨 seedBase 选择一致 **5/6**；noopShare 跨 block 逐树差 ≤5.7pp ⇒ 「零收益率比胜率稳一个量级」前提成立。**未满分的原因**：① d1 主键无动态范围（0.0–3.3% 全落带内，增益实出 winRate 次键——d1 需 ≥32 局/方向或 K≥5）；② d7 off/bundle 臂均值被平局黑洞的 1–2 局 ±100pp 样本主导（评估口径应换 0.5 记分 + 平局率）。另对账：与 `analyze.py` 配对公式逐格一致；d7 零收益率与 NDNE-RECOUNT §3 **18/18 格一致**（二次复核 P1-3 判据）。

### P1-3 零收益判据入 core 工具链 ✅ 2026-09-17 完成

> **✅ 落点**：纯判据 `src/runtime/plan-oneshot/noop-cast.ts`（20 单测）+ 读取对齐 `cli/noop-cast-io.ts`（13 单测）+ CLI `plan:noop-stats`（`cli/run-plan-noop-stats.ts`，注册于 package.json）；与实验脚本在真实 run 目录逐行对账一致（`d1-mon-t0-d7-a` 297/108/36.4%、三步窗口 diff=0）；窗口复测（markers A/B 26 个 `*-a` 批）：池化 65.9% vs 64.8%、d1 2.9% vs 2.4%、d7 80.8% vs 79.6% ⇒ 单步即可（旧断言 38.4% vs 37.5% 为其聚合子集）。口径已写进 metrics §10.16；`tools/{noop.py,ndne2.ts,ndne3.ts}` 保留为对账物。
> ⚠️ 两处归因更正：① "固定 side=0 丢半样本"的历史 bug 在 **`ab/tools/ndne.ts:13`**（side 当命令行常量），不是 ndne2.ts（ndne2 逐局取 `trace.side`）；② 更细的口径发现：`--side` 只选 trace 文件，**视角逐局取 trace 头部 side**（镜像配对下一半局 side=1，固定视角会按对手记账——`mirroredGames` 计数已进报告）。

### P2-1 管线固有缺陷（来自 PIPELINE-LIMITS）✅ 2026-09-18 完成（三条全裁"改文档"）

> **✅ 落点**：处置文档 `output/nn-anchor-8deck-20260916/analysis/audit/PIPELINE-LIMITS-DISPOSITION.md`（逐条结论/理由/证据/diff 指针）。
> ① **fallback `conservative` ≡ `declare_end` ⇒ 裁为设计行为、不实现第二腿**：实现第二腿会改变全部历史计划在新批跑中的行为（跨代可比性断点），且第二腿生产不可达（r4 语料 10620/10620 全选 declareEnd）⇒ 代价≫收益；提示词侧经核查已准确（`plan-schema-spec.md:28`、`author-system.md:49` "exact semantics…"）一字未改。落点 = `plan-player-io.ts` 的 `applyActionFallback` JSDoc（三政策精确行为 + 不实现理由）+ `plan-player-io.test.ts` 新增「fallback 行为钉住」4 用例（declareEnd 优先 / 与 declare_end 等价 / 缺席时取最低费用对照 / costOf 含 ENERGY）。
> ② **turn 作用域 ⇒ 改文档**：`prompts/field-reference.md` 五处深改（`actionsTakenThisTurn` 加 scope trap 段——turn = 本方一次连续行动权、对手一行动即清零、`==1` 在每个对手动作后重新成立；`setsTurn` 更正为 turn-scope；三个 history 字段小节改题 + `skillUsedThisTurn` 按 skill **type** 记的集合行为；示例对从 setsTurn 改 sets（慢动作后 setsTurn 落地即死）；新增 Common mistake 两条）。⚠️ **残留移交**：同一"this round"错简写仍在两处被 sha 钉住的常驻文件（`plan-schema-spec.md:6`、`sequence-fields.md:7-22`）——改动需重钉 4 组 14 个 sha 常量且会破坏 OFF_BASELINE"= 压缩改造前形态"这一含义，配方已写在处置文档 §2.6，**已清尾（2026-09-18，见 P2-4① ✅）**。
> ③ **反思回路价值证据 ⇒ 改文档（A）+ 代码闸延后**：证据 = coverage +1.9pp/fallback −1.9pp 的同期环路外对称测量 50.3/50.8/50.8/49.3/48.1%（n=896/代，p=.40–.97，r4<r0；`output/tournament-48-flash/measure/measure-report.md` §1）+ r0→r4 规则体 92.8% 逐字未变 ⇒ 「机械指标层有效、强度层无效」。不加"配对胜率不升则拒"代码闸的理由：当前协议分辨 20pp 需 ≈43 棵树/臂，闸只会 no-op/空转；前置 = 协议 v3（P1-1）验收。落点 = `AGENTS.md` 的 `plan:reflect` 行判读纪律段。

① `fallback:"conservative"` ≡ `declare_end`（第二腿死代码）——要么实现第二腿，要么改文档/枚举；
② turn 作用域行为（`actionsTakenThisTurn`/`turnFlag`/`lastActionCase`/`skillUsedThisTurn` 换手即清零）——至少要同步进 `field-reference.md`（模型正因不知情而写出失效守卫）；
③ 反思回路的价值证据（coverage 提升但强度不保）。
**验收**：每条给"改代码 / 改文档"的明确结论 + 对应测试或文档 diff。

### P2-2 `--decision-discipline` 各条款的最终处置 ✅ 2026-09-18 完成

> **✅ 落点**：裁定 = **保留为实验开关（不删）**，默认 off 的含义 = 旧捆绑包全关（连字节都不动）。逐条款一句话实测结论写进 `AGENTS.md` 的 `plan:author` 行（`econ,phases` 唯一不伤任一侧但未证明收益 d1 +6.3/d7 ±0.0；`endchk` d7 有害 −46.9/−68.8pp；`idem` 单独无效；`candsem`/`layers` 单独无收益；无条款复现 bundle 修复，bundle 在 d1 稳健受害）；`run-plan-author.ts` / `run-plan-reflect.ts` 的 doc comment + usage 串加 `(experimental; off by default)`——全部只进代码注释/console 文案，**六条 sha 参照值全部未动**（复核 `plan-prompts.test.ts` 49 passed）。

当前默认 off、`on` = 旧捆绑包。已知：`econ,phases` 唯一不伤任何一侧但未证明收益；`endchk` 在 d7 有害；`idem` 单独无效。
**验收**：删除或明确标注"实验开关（不建议默认开启）"，并在 `AGENTS.md` 一句话给出每个条款的实测结论。

### P2-3 修 author 的失败路径 ✅ 2026-09-18 完成

> **✅ 落点**：新增写入文件前的检查 `src/runtime/plan-oneshot/cli/plan-landing.ts`（`landAgenticPlan` / `failAuthorWithoutArtifact` / `markSalvagePlan` / `removeStalePlanArtifact`），author 三条起草路径（one-shot / `--candidates` / agentic）统一走它：**`failed` ⇒ 不写入文件 + 删除 `--out` 路径上遗留的旧产物**（消费方以 `[ -f ]` 当成功闸，删除后"文件存在"重新等价"本次成功"），`.harness.json`/`.transcript.jsonl` 保留作诊断证据并标 `planWritten: false` / `salvage: false`；**`turn_cap_draft` ⇒ 写入文件但双点标 salvage**（plan `sampling.salvage: true` + harness `salvage: true`，planId 按标注后内容重算——`computePlanId` 只剔除 planId/parentPlanId/createdAt，`sampling` 进哈希，选它因 reflect 的 `finalizeMerged` 整体重写 `sampling` ⇒ 键不随谱系传播）；`final` ⇒ 原样。`HarnessStats` 增 `planWritten?` / `salvage?` 增量可选键（`agent-loop.ts` 只加字段，行为零变化）。回归测试 `cli/plan-landing.test.ts` 4 用例（走真实 `runAgentLoop` mock responder + 真实文件系统：failed 清遗留 + exit 1 / turn_cap_draft 双标注 + planId 自洽 / final 原样 / legacy 兼容）。
> **根因**（实证 `output/decision-discipline-markers-ab-20260917/logs/author-mon-d7-t1.log`）：旧实现 sidecar 先于产物判定无条件写出，失败分支只 `return`——既不写 plan 也不清既有 plan；复用同一 `--out` 的重试工作流于是留下"失败 sidecar + 上一代可用 plan"的自相矛盾。
> ⚠️ **同构遗留**：`run-plan-reflect.ts` 的 agentic（~L1545-1607）与 one-shot（~L1678+）结束处理是同一缺陷的独立实现（失败先写 sidecar 再 exit 1、不清旧产物、turn_cap_draft 无标注），与 patch 兜底/portfolio 目录产物耦合，修复不琐碎 ⇒ 留待下一轮（见 P2-4 新增条）。

`mon d7 t1` 出现过 **`terminatedBy=failed` + exit 1，但仍写出可用 plan**（取到有效 planId，重试后才是 `final`）⇒ 产物内容自相矛盾、易被误采信。
**验收**：失败即不写入文件，或写入文件即标 `salvage: true` 并写进 `.harness.json`；补一条回归测试。

### P2-4 其他小项

- `run-plan-chain-stats.test.ts` 的 5s 超时余量仅 ~6%（实测 4.718s）⇒ 提高该用例 timeout（本次全量跑已 flake 一次）。**✅ 2026-09-17 完成**：定位到最重用例 = 「planRef 不可解析 → 该层不进组合（unresolved 告警）…」（沿祖先目录做有界搜索；全量跑并发实测 2.4s，同文件次重 0.3s，与 4.7s 读数同源），已在该用例显式加 `{ timeout: 20000 }`（不依赖 vitest 默认 5s）。
- 伤害标记覆盖 ✅ 2026-09-18 完成：~~目前只覆盖技能行~~ ⇒ 三层落地（`card-face-table.ts` + `deck-detail.ts`）：**Tier 0** 卡牌行渲染卡面字面量伤害/治疗/dynamic（`literalDamageMarkers`，与技能行同源；甜甜花酿鸡出 `heal 1`、机械装配线出 `base dmg 1 physical`）；**Tier 1** 召唤物归属（summon 句柄符号表：文件局部优先 → 全局唯一、重名弃键、版本选择同 `get`；`summons: <Name> [end-phase N type · usage N]`——**只标逐次触发 + usage，绝不加总**；覆盖率 = 活跃版本 98 槽 95 成功，3 个失败全为 `c.summon(target)` 类闭包变量、不渲染）；**Tier 2 裁掉不做**（`effect: attachment` 与行内 type/subtype 冗余，且会对 162 张非伤害装备误标"伤害未知"；dynamic 装备由 Tier 0 如实覆盖）。卡牌行**不出** `utility only`（与 summons 标记自相矛盾）。`cli/modules.ts` 的 card_detail 模块接通同一 `cardFace`（保"与首轮牌表同一套标记"不变量）。测试：card-face-table 29 + deck-detail 23；口径入 metrics §5.11（标记清单 10→12 类）。遗留：`332015` 的 `c.summon(c.random([...]))` 内层句柄扫描不到（已知边界，代码注释已注明）；召唤物展示名多为 DSL 句柄名（中文名需 assets 侧名字解析器，扩展点）。
- **salvage 产物消费提示（P2-3 最后阶段）** ✅ 2026-09-18：`plan:validate` 输出段 + `batch-runner.ts` 的 `loadPlanWithValidation`（batch 主计划与对手计划同通道）在 `sampling.salvage===true` 时给一行提示（兜底写入文件的产物非模型定稿，不阻断）。AGENTS.md 两行已同步。
- **reflect 代码闸（配对胜率不升则拒）** ✅ 第一步落地（2026-09-18）：独立 `plan:gate` CLI（`plan-gate.ts` 纯函数 43 单测 + `cli/run-plan-gate.ts` 15 单测含真实引擎 e2e；`package.json` 注册）。**对局一致性机械执行**（用户硬性要求）：side/对手牌表/gameVersion 从 `--run-dir` 证据目录推导（镜像自比批 = 合法 + warning；错配 fail-fast 不落产物）；逐种子差分 bootstrap CI（确定性种子）→ 三区裁决 adopt/reject/inconclusive（退出码 0/1/2 + `adoptionBlocked` 机读键）；**zero-difference 守卫**把"全平局/两侧同结果"与"显著不升"分开。实测自证：真实臂 r0→r1（n=16）+25pp ΔWR 但 CI 跨 0 ⇒ inconclusive；退化 fixture（coverage 38.9%→77.8% 但 Δ 恒 0）⇒ inconclusive——P2-1③ 的机械演示。口径入 metrics §10.19（含 `--games`=配对数非每方向、pp 两尺度两条陷阱）。**第二步（reflect 内置 `--strength-gate` 旗标）为后续议项**：接入点建议 = `run-plan-reflect.ts` 的 finalGate 单树分支（写候选稿临时文件 → 调 runPlanGate → verdict 折进 report；`--patch` 模式限定，one-shot 无 finalGate 走编排脚本层）；编排脚本层零改动接入已可用（reflect 写入文件后调 plan:gate 按 exitCode 采纳）。已知边界：单 run-dir（交叉对手证据包需逐组闸+汇总，扩展点）；portfolio 层化闸未做。**小规模实测（d1 镜像臂 r0→r1→r2 修订链）**：n=64 时点估计虚高（+9.4pp），n=176 收缩（+5.1/+1.7/+6.3pp，传递性自洽 5.1+1.7≈6.3），三对全 inconclusive（CI 紧跨 0）——效应量级 ~3–12pp ΔWR 卡在 n=176 的 MDE80=14.6pp 分辨线下方。**采纳策略据此裁定为实用档（2026-09-18，用户确认）**：`reject`/`no-op`/守卫 inconclusive（无测量/测量失败/已证零差异）阻止；普通 inconclusive **放行但留痕**（`adoptionBlocked=false` + `adoptionNote`，接入方须记 verdict 入产物）——全冻结会卡死进化，闸拦的是显著退化与零信息产物。
- **"this round" 错简写清尾（P2-1② 移交）** ✅ 2026-09-18 完成：`plan-schema-spec.md:6`（"this round"→"the current turn" 作用域事实，**不带字段指针**——off 控制臂无 `plan.flag.*` 定义，裸指针会诱导幻觉）+ `sequence-fields.md` 八处措辞 + 死示例清尾（慢动作 setup 的 `setsTurn`→`sets` 三处、新增一支合法 fast-chain `setsTurn` 示例、例4 空转守卫 `self.cardPlayedThisTurn.322008==false` 整块删除）。14 条参照值三轮重钉（OFF 3 / ON 3 / V2 4 / PATCH 4），终值见 metrics §5.7 断点注记与 §5.10；parity 4/4 独立求值 PASS；decision-discipline 条款 sha 与 bundle/all-6 参照值未动。⚠️ "off = 压缩改造前形态"恒等式自此失效（metrics §5.7 已注记）；工程坑记录：**edit 工具会把混行尾文件整体规范化**（`plan-schema-spec.md` 为 CRLF×42 + 末两行 LF，须脚本还原核对）。
- **reflect 失败路径同构缺陷（P2-3 移交）** ✅ 2026-09-18 完成：写入文件前的检查泛化为 `landPlanArtifacts` / `landReflectAgenticPlan` / `failWithoutArtifacts`（`plan-landing.ts`），reflect 两形态（单文件 / portfolio 目录）全接入——failed ⇒ 按产物清单清理（与 manifest 输入重合的路径标 `isInput` 跳过并告警；**`portfolio.json` 定性为输入文件永不删**）；turn_cap_draft（含 patch 兜底强制重设 status 的路径，判据取 `stats.terminatedBy`）⇒ 逐产物标 `sampling.salvage` + 逐层 planId 重算；顺带修真缺陷：manifest lineage 改按**写入文件后**的树写（旧代码 salvage 场景 manifest 说 A、文件是 B）。回归测试：`plan-landing.test.ts` +6 / `reflect-portfolio.test.ts` 6 its。刻意不做：早期启动失败（版本/portfolioId 断言 return）不清理 `<out>`（彼时它是活着的上一代产物）。metrics §7.1 已同步。

### P3 待决策问题（需要你拍板）

1. **路线**：提示词三连（bundle/拆分/标记）都没有复现收益，是否正式停止"加条款"、转 P1-2 选择器？
2. **默认值**：`--deck-detail-markers` 保持 on？（我倾向 on：标记是事实修正，且 A/B 的"未通过"是欠功率而非有害证据）
3. **指标**：是否把「零收益施放率」提升为决策树的一等指标（写进 metrics 文档 + 进 author/reflect 反馈环）？

---

## 6. 口径陷阱清单（踩过的坑，勿重犯）

### 6.1 ⚠️ 零收益判据的三式与各自污染面（2026-09-17 P0-2 重算定案）

`oppHpDelta = totalHp(after) − totalHp(before)` ⇒ **对手掉血为负**。历史上存在**三种**判据，污染面各不相同，勿再混为一谈：

- **① 现行（修正三项式）**：有效果 = `oppHpDelta < 0 ∨ boardDelta > 0 ∨ (energyDelta > 0 且 ≠ 999 换人哨兵)`。现行实现 = `src/runtime/plan-oneshot/noop-cast.ts`（P1-3 已入库，`plan:noop-stats`），与 markers-ab 修正后的 `tools/noop.py` 逐行对账一致。
- **② 符号写反**：有效果 = `oppHpDelta > 0`，把**造成伤害**判成零效果（"爆发 13133 11/11 零效果"即由此而来；单步/三步窗口一致 ⇒ 不是结算延迟）。**真实污染面 = markers-ab 的 d1 读数**：23.9–38.4% → 修正后 0–6.2%（d7 的 13052 读数 ~97% 不受影响，那本来就是零收益）。
- **③ 方向无关宽松式**：零效果 = `hpΔ==0 ∧ bdΔ==0 ∧ enΔ≤0`（对伤害安全，但把"场面缩小/治疗对手"也算有效果）。**污染面 = variance §3.1 / ab §3 的 d7「44–98%」旧读数**——本节旧版把这笔账误记在 ② 名下，P0-2 逐格复原（variance 9/9 + ab 8/8 全格复现）更正。

重算定案（产物 `output/decision-discipline-variance-20260917/NDNE-RECOUNT.md`，复跑 `tools/recount-all.sh`）：variance d7 修正后 **46.1–97.9%**（合并口径）；**「唯一 0% 的树 = d7 最稳赢家」仍成立**（econph t1 合并 0/395，其余 8 树 46.1–97.9%，断层更大）⇒ 未加勘误块，只在 `variance/REPORT.md` §3.1 加口径指针；`ab/REPORT.md` 新增 §12 勘误块（另抓到一处与判据无关的计数错：`ev-ctrl-d7-r2` 的 13052 施放 67→**80**）。

### 6.2 单棵树 × 32 局不能用来裁决（历史教训）

镜像 null 实测 46.9–78.1% ⇒ 所有 ≤15pp 的单树结论都不可读。要么用协议 v2 的双向配对，要么上 K≥8。

### 6.3 d7 的平局黑洞

同树互打在 d7 恒为平局（慢速卡组拖到回合上限）。后果：① 参考树若会 stall，ΔWR 退化成"是否 stall"的二值读数；
② 与 stall 参考配对的树可能拿不到任何有效配对槽（本轮 3/6 棵树）。**处理方式**：平局按 0.5 记分并单列 stall 表型。

### 6.4 参考树与被测臂同源（本轮设计缺陷）

REF = `moff.t0`（off 臂自己的树），且它恰是 d1 最弱的树（同臂 t1/t2 比它高 43.8/50.0pp）⇒ ΔWR 的量纲被放大。
两臂对同一 REF 比对在期望上公平，但解释臂间差时要额外小心；P1-1 负责修。

### 6.5 `--deck-detail-markers off` 不再是"修复前"

`skillIdsByCore` 的 id 修复在旗标之外 ⇒ off 臂字节也已变化（d1 夏沃蕾 `#13132`、d7 莱欧斯利 `#11113`）。
任何"与更早 off 臂逐字节比对"的说法都失效（已记入 MARKER-AUDIT §2.2 与 markers REPORT）。

### 6.6 环境坑

`NODE_ENV=development` + `gnx` ⇒ `TypeError: __name is not a function`（**不要设**）；
`output/**` 下的脚本 import 用 `../../../src/...`；批跑 config 必须用 `D:/AI/...` 正斜杠路径（MSYS `/d/...` 会 ENOENT）；
长任务要用**受管后台作业**（裸 `nohup &` 会随调用结束被杀）；`gh`/`corepack` 无关。

### 6.7 ⚠️ 不可复核的断言 = 没写（本次被抓到一次）

2026-09-17 复核发现：`decision-discipline.md` 的"拆分前 sha `972d7b7e…4ce1`"**无法复现**——
拆分前的文件从未进 git（`git cat-file -e HEAD:…` 不存在）、已被删除；用现有片段在
`\n` / `\r\n` × 去尾 / 保留 × 有无尾换行 × 条款顺序的 16+ 种组合下都得不到该值
（当前真实值见 §3.2/§3.3）。**教训（写进纪律）**：

1. 任何 sha/哈希断言必须**附带可执行命令**（本文 §3.3 那种三段式），或**直接由测试钉住**；
2. 被删/被重写的中间产物，其哈希**不得作为"逐字节等价"的证据**——要么把原件留在
   `output/**`（或提交进 git），要么改用"当前可复现量 + 拼装恒等式"来表述；
3. 这次能发现，是因为**条款合成器当时零测试覆盖**（§3.2 的 `plan-prompts.test.ts` 那 4 条是
   事后补的）——凡是"只在文档里声明、代码里没有对账点"的等价性，一律视为未验证。

### 6.8 协议 v2 反向批的配对记分读错文件（P1-2 踩到，已修）

协议 v2 的反向批（参考执舵、候选为对手计划）目录里同时有 `summary.json`（参考的统计）与
`summary.side1.json`（候选自己的统计）。**配对记分必须读反向批目录的 `summary.json`**
（其 losses = 候选 wins）；读 `summary.side1.json` 会把候选的 losses 重复计入
（读数差 2 个胜场量级）。已在 `cli/run-plan-select.ts` 的 `pairedScoreOf` 注释写死。

---

## 7. 附录：重跑命令速查

```bash
# 单测（本线触点；含提示词 sha 基线与条款集复现基线）
cd packages/gi-agent && pnpm exec vitest run \
  src/runtime/plan-oneshot/cli/{deck-detail,plan-prompts,modules}.test.ts

# 提示词 sha 基线打印（off 态三条 + 逐条款 + bundle；复核见 §3.3）
pnpm exec gnx output/decision-discipline-markers-ab-20260917/tools/prompt-shas.ts

# 标记机检（on/off 逐字节 + 标记行抽查）
pnpm exec gnx output/decision-discipline-variance-20260917/tools/render-markers.ts

# 漏标系统排查（全量字段 / 实战牌表逐卡）
pnpm exec gnx output/decision-discipline-variance-20260917/tools/audit-fields.ts
pnpm exec gnx output/decision-discipline-variance-20260917/tools/audit-deckfacts.ts

# 标记 A/B：读数 / 机制 / 行为
cd packages/gi-agent
python output/decision-discipline-markers-ab-20260917/tools/analyze.py
python output/decision-discipline-markers-ab-20260917/tools/tree-probe.py
pnpm exec gnx output/decision-discipline-markers-ab-20260917/tools/ndne2.ts \
  output/decision-discipline-markers-ab-20260917/battles/d1-mon-t0-d7-a \
  output/decision-discipline-markers-ab-20260917/_analysis/act-d1-mon-t0-d7-a.json
python output/decision-discipline-markers-ab-20260917/tools/noop.py   # 对账物（已被 src 版取代）

# 零收益施放判据（src 版，P1-3；逐技能/逐规则/逐局零收益率，--window 1|3 窗口对照）
pnpm run plan:noop-stats output/decision-discipline-markers-ab-20260917/battles/d1-mon-t0-d7-a

# 重新起草 + 批跑（12 棵树；LLM 依赖 .env 的 DEEPSEEK_*）
bash output/decision-discipline-markers-ab-20260917/author-all.sh
bash output/decision-discipline-markers-ab-20260917/run.sh battle d1 a   # b / d7 a / d7 b
```

---

*本文是这条线的**单一入口**：阶段结论只在这里汇总，细节一律以 §1/§2/§4 指向的产物为准。*
