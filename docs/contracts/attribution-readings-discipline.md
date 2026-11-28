# 归因管线：判读纪律与治理

> 口径契约（L4）：本文件是「归因管线的读数判读纪律/强度闸/核验与纠偏」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

- **读数是读数、不是强度证据（attribution READINGS — NOT a strength verdict）** — 归因产出是读数（与 coverage/fallback/constraint-miss 同级），不构成「修订更强」的证据；正确用途 = 定位瓶颈、生成修订假设、给 reflect 提供 justification 素材。来源：spec §一 L27/§七；todo L10；W1 L7-9；W1.4 §4。
- **`plan:arena` / `plan:gate`（强度裁决通道）** — 强度裁决只走配对胜率。来源：spec §一/§七；W1 §5.2；W1.4 §4。
- **宁可漏报不可错归因（spec §6.2 精神）** — 低于噪声门槛的归因标 n/a；对应 SIOP Proposition 3。来源：spec §一 L28/§6.2；types.ts:104-105。
- **口径护栏（guardrails / readout 行）** — 每个归因报告头部必须带：采样配置（K、种子集、π_ref 版本）、n/a 占比、镜像反对称检验结果；reflect 段内强制回显配对种子集、参照策略、K 阶梯+τ、剪枝阈值、实测/总点数、CI 口径。来源：spec §七 L241；W1 §4；W1.4 §4；types.ts:396-404。
- **cutoff / 断点 / 口径断点 / pre-cutoff / post-cutoff / canonical 断点声明** — 引擎修复落地并重建 dist 之后的口径分界点；跨断点的历史读数与修复后读数不可直接比较；任何跨断点对比表必须引用权威断点文件 `CUTOFF-NOTICE-20260926.md` 或两侧分别标注 pre/post-cutoff。来源：CUTOFF L3-19；W0 §8；W2.2 §5；eff 头部补记。
- **逐项可比性（表）** — 声明每个产出/读数是否跨断点可比的表。来源：CUTOFF §逐项可比性。
- **总量指标 vs 归属指标** — 跨断点时总量类（damage/heal/energy/ko 合计）可比；来源归属类（defId 归属，如 other 桶占比）不可比。来源：CUTOFF L42-44；W0 §5。
- **归因管线内部断点（L0）** — `_pre-w0-prefix-backup/event-attribution-summary.json` 与 `event-attribution-summary-postw0.json` 不可同表。来源：CUTOFF §归因管线内部断点。
- **变异流差距的两口径（HP 损失 vs mutation 条数）** — 引用「变异流差距」读数必须声明口径：HP 损失口径与 mutation 条数口径（≈49%）不同。来源：fix L95；W0 L115-119/§9-2；todo 新坑②。
- **不同K值下不可比 / 同种子可比前提（`--seed-set branch-q-v2`）** — 不同 K 档 regret 数值不可直接比较（verdict 判定可跨档一致）；所有与历史可比的读数一律同 seed-set，不满足即不可比。来源：W1 §7.3/§5.1b/L10-11；todo 新坑①④。
- **权重修复的受益前提（backfill / 重采）** — 权重修复只改新采集样本；已落库数据要受益需重采或 backfill。来源：todo 新坑⑤；W4A 全文。
- **诊断只进 console/JSON（段内不含 CJK）** — 中文 console 诊断不进 prompt；reflect 段内只报条数 + 英文归类。来源：W1 §4；W1.4 L45-46。
- **S-M1 无泄漏审计 / sha 参照值 / `--evidence engine-only`** — prompt 内不得出现 `oracle`/`nn` 字样；`prompts/*.md` 由哈希参照值守卫；engine-only 是 reflect 的证据模式开关。来源：W1.4 §4；W1 §6.2。
- **oracle-free** — branch-Q 扫描为纯本地引擎续打的 oracle-free 口径（继承 NN 路径的读数空位，见 macro 契约「概念位置 / 读数空位」条）。来源：W1.4 §1。
- **写入边界（硬规则）** — 归因管线只允许写 `packages/gi-agent/src/learning/attribution/` 与 `packages/gi-agent/output/attribution-testdata/`；动已有文件先出提案。来源：todo 执行提示；W0 §9-5；CUTOFF L46-50。
- **批次编年与核验结论** — W0–W5 批次编年、批次落地标记、抽取期四组核验结论归记录层：[2026-10-17-attribution-w0-w5-batch-chronicle.md](../records/implemented/process/2026-10-17-attribution-w0-w5-batch-chronicle.md)。
- **镜像（baseline 镜像对局）** — 同牌表、同策略、逐种子对称的对局；镜像下「先手优势」类混淆不存在；LOCO 不能用镜像对照（恒 null）。来源：eff L15；WDR 口径护栏/§7；W3S §W3.4。
