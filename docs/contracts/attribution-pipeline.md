# 归因管线：分层体系与管线结构

> 口径契约（L4）：本文件是「归因管线 L0–L4 分层体系」术语与口径定义的唯一家；入口与索引见 `packages/gitcg-theory/gi-tcg/framework/attribution-glossary.md`。
> 「来源」列简称全表（spec / fix / eff / todo / W0–W4B / types.ts / ofm 等）见 glossary 的「来源简称表」；行号沿用原引用。

- **归因管线（attribution pipeline）** — 以 Φ/红利归因读数为产出、按 L0–L4 分层推进的独立管线；落在 `packages/gi-agent/src/learning/attribution/`，只 import 已有组件、不改已有文件；生产/消费边界 = gi-agent 生产证据，gi-ml 消费（`@gi-tcg/ml/contracts` 同步契约），reflect 证据包与 RL 数据集为消费端，不反向依赖。来源：spec §五；todo L9；W3S L1-16；types.ts:8-17。
- **SIOP（arXiv:2605.04984）** — 理论来源：势函数逐回合信用分配框架；本项目处于其 Proposition 2 的 supervised limit（q=1），可靠度信号由模拟器反事实采样替代 NLI 含义聚类。来源：spec L13/L53/L66；todo L62。
- **L0 事件层（event-attribution）** — 机械归因：每点伤害/治疗/充能/过牌按事件源聚合，精确、零采样；只能分解直接效果，战略贡献上交 L1+。来源：spec §三 L97/L104-108；W0 §5；types.ts:40-69。
- **L1 窗口层（window layer）** — combat-windows 窗口内对行动对（|S|≤6）算二阶红利，验证 setup→cash-out 类交互；验证通过的组合注册为候选宏单元进 L2。来源：spec §三 L98/L110-115；W3S §W3.1；WDR 全文。现状：已投产。
- **L2 宏行动层（macro attribution layer）** — 声明的 comboLine 折叠为宏单元，跨宏 + 普通行动做截断 Shapley（单元 ≤20）。来源：spec §三 L99/L117-121；W3S §W3.2；W32 全文。现状：已投产（端到端）。
- **L3 链层（chain layer）** — >10 步串联链：log-π 分解 + 不可约三元组，成本 O(k·K) 与链长线性。来源：spec §三 L100/L123-127；W3S §W3.3。现状：未投产——需锚点 schema 扩展 milestone 谓词，读数不产出。
- **L4 牌组层（deck layer）** — 30 卡联动不以单条轨迹为单位：LOCO 卡组消融 + 里程碑分段（段间宏 Shapley、段内回 L3），反哺 llm-deck-analyzer 与 plan author。来源：spec §三 L101/L129-134；W3S §W3.4。现状：未投产——口径与成本需立项，读数不产出。
- **长链专项（>30 步，spec §四）** — 串联链是串联系统，交互结构由割集刻画（最小割集=1），故全组合红利 2^k 退化为必然性检验；有信息量的量是逐条件概率与不可替代性（均线性成本）；>2 阶交互只出现在小规模并联子结构（≤5），局部回窗口红利。来源：spec §4.1。
- **批次编年（W0–W5）与 spec 落地顺序** — 批次史、引擎三修复事故与验收读数归记录层：[2026-10-17-attribution-w0-w5-batch-chronicle.md](../records/implemented/process/2026-10-17-attribution-w0-w5-batch-chronicle.md)；批次文档简称（W0/W1/W1.4/W2.2/W3S/WDR/W32/W4A/W4B/CUTOFF）照 glossary「来源简称表」。
- **12 局测试数据（game-0001..0012）** — 镜像 baseline 对局（seed 10000–10011），每局 `game_state_log.json` + `meta.json`。来源：eff L15；W0 §4.3；WDR 口径护栏 L19。
- **契约类型族（schema_version 各自独立演进）** — 各层 schema 独立版本键：`potential.v1` / `event_attr.v1` / `delta_phi.v1` / `branch_q.v1` / `game_attr.v1` / `window_slice.v1` / `window_slice_set.v1` / `window_dividend.v1` / `macro_attr.v1` / `chain_attr.v1` / `deck_attr.v1`。来源：types.ts:20-21 及各接口；W3S L5-7。
