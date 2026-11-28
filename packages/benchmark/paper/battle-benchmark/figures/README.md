# Figures — 截图/图表清单（手动补充）

论文草稿 `main.md` 中引用的图片占位符。截图放入本目录，文件名保持一致即可被引用。
建议用 standalone / web-ui-core 前端（`cd packages/standalone && pnpm dev`）或对局回放 UI 截取；
管线示意图（fig3）可绘制而非截图。

| 文件 | 用途 | 内容 |
|------|------|------|
| `fig1-character-card.png` | Figure 1（左） | 角色牌详情：名称、HP、元素、普通攻击/元素战技/元素爆发及其骰子与充能费用（可参考 PTCG-Bench Fig.1 的标注风格，加文本框标注 Textual Info / Numerical Info） |
| `fig1-board.png` | Figure 1（右） | 完整对局盘面：双方出战/后台角色（HP、充能、元素附着）、手牌、元素骰区、召唤物区、支援区、牌堆与回合计数。隐藏信息（对方手牌）与可见信息对比最好能在图上区分 |
| `fig2-replay-ui.png` | §3.1 引擎/回放 | standalone 回放或调试界面截图（可选，用于 Appendix/§3.1 说明引擎可视化） |
| `fig3-loop.png` | §3.2 管线（v0.3 oracle-free） | author–execute–revise 管线示意图（可绘制）：牌表+规则表+对手情境 → 离线 author（LLM one-shot/agentic，可选 anchor）→ 三层校验+bounded repair → GamePlanV1 决策树 → 确定性批跑（vs baseline/MCTS/固定 plan，逐决策点 plan_trace）→ engine-only 证据归约（coverage/fallback/thenMiss/零匹配/threat/declareEnd）+ 泄漏断言 → reflect 逐规则 verdict → patch/全量修订 + 静态回放 →（可选，规划中）机械选择 → 下一代 plan。LLM 只出现在 author 与 reflect 两个盒子；全程无 score-based oracle |

## 后续实验图（占位，待实验运行后生成）

- RQ1：各 backbone 单元格内 WR 面板 + coverage / fallback / thenMiss / 零匹配条形图 + 8 卡组对阵矩阵热图
- RQ2：代际学习曲线族（WR / coverage / fallback / thenMiss / 消融裁决，带 CI；含 no-reflection 对照）
- RQ3：harness/scaffold 消融表（可只出表）
- RQ4：transfer/retention 矩阵 + evidence-source（单对手 vs 交叉对手）与 portfolio 对比
