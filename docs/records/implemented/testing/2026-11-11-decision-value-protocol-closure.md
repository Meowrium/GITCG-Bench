# Agent Note: 决策收益实验的协议闭环（锚点反馈、欠账回注、逐规则过滤与调用台账）

Status: implemented — 三处修复与调用台账闭环已落地并通过零 LLM 回归；第三次真实 treatment smoke 仍 0/4 封出，主比较不可估计，批次保持 pilot

## Problem

t5 的第二次真实运行（attempt 2）暴露出四类**工程问题**，它们消耗 treatment 的 10 轮预算，却与方案本身无关：

1. **patch 锚点不可执行**：模型提交 `position.after: general:47` / `before: general:49`（缺 `global:` 段），服务端只说 `has an invalid ruleRef`，既不给形态也不给树内真实键；整条命令被拒、白烧一轮。
2. **scoped verdict 欠账只在最后一轮可见**：ds-d4 第 2 轮改了 `single:7:global:10`，第 7 轮 final 写成 `keep` 才被收尾覆盖检查打回；此时只剩 3 轮，欠账无法还掉。
3. **逐规则读数按 kind 混聚**：`sequenceOutcome` 的 per-rule 主块把 `turn` 与 `switchCombo` 混在一起排序，纯组合规则会挤进主读数，与 totals 口径不一致。
4. **调用台账不闭合**：编排脚本的 5 个调用点没有统一出口，失败/异常路径可能不记账，旁档存在性与预算例外无法逐条复核。

四格 treatment 在 attempt 1 与 attempt 2 都是 `turn_cap_draft`（10/10、salvage、无 `portfolio.r1.json`），封出率 0/4。主比较 `T-vs-C` 与 `T-vs-R0` 因此不可估计。

## Decision

在不新增旗标、不改轮次/采样/证据、不改变 control 默认行为的前提下，把四类问题收敛到既有 `--decision-value-adoption`（D 层）与编排脚本：

- **t1（锚点）**：patch 解析与合并各接受一个可选的「当前工作树引用索引」；失效锚点追加形态事实、同层同链 priority 清单、最近锚点（带 `then=` 动作/卡）与 phaseId 闭集，只有形态修复候选唯一且在该层时才写 `did you mean "<key>"?`。命令仍整批拒绝，不自动补前缀、不改模型语义。
- **t2（欠账）**：判据仍是 `coverageProblemsOf` 一处；新增带来源视图（键 + 来源 + 仍缺什么），在改树成功与 draft/final 被拒时提前回注 `scoped verdict debt:` 全文（不截断、按 changed > zero-hit > evidence > 显式复核分组），并点名「改动本轮不得降级为 keep」的键。收尾覆盖闸与两处 return 一字未改。
- **t3（读数与台账）**：逐规则主块只聚 `witness.kind = turn`，`switchCombo` 独立分组并标注不进 totals；`totals` / `byKind` 口径不变。编排脚本新增 `runCallWithLedger` 单一出口，真实调用无论成功、非零退出还是抛异常都恰好记一条，含 `attempt` / `seed` / 退出状态 / 旁档存在性与哈希。
- **顺序**：先零 LLM 重放 8 个 turn-cap 现场（21 项检查）裁决 smoke 准入，再按冻结配置跑第三次真实运行，最后由独立成员从原始 harness 重算封出率与配对。

## Implementation

三处修复都挂在既有开关上：两开关 `off` 时 prompt、反馈与错误文案逐字节等于旧实现；`--route-audit on` 的旧欠账文案不变。真实运行只增加两处**文本**差异（patch 被拒时的锚点提示、patch/final 反馈里的欠账清单），单元、轮次、证据、种子、温度、模型一律不动。

零 LLM 回归（零真实调用）：48 个 patch 提交点的拒绝/合并判定与归档 0 不一致；8 个现场末树键面与归档相同；两份 ARCHIVE-MANIFEST 136 个文件 sha256 全部成立；45 个改树提交点后欠账 45/45 非空，重建的收尾闸文本 4/4 逐字等于归档 rejection；`test-call-ledger.ts` 的三类 fake caller 各恰好一条台账、凭据不外泄，真账逐字节不变。

第三次真实运行（attempt 3，仅 ds-d4 / qw-d4，各 10 轮）：两格仍 `turn_cap_draft`、未封 `portfolio.r1.json`。封出率 **0/4 → 已执行 0/2（全集 0/4）**，没有改善。欠账回注在 transcript 里可见（ds-d4 6 条、qw-d4 7 条，最多 33 个必填键，含 `single:7:global:10`）；锚点反馈本轮未被触发（`invalid ruleRef` = 0、`did you mean` = 0）。两格仍死于 D 层合法阻断：`decision-value/generatedButUnusedDice` 点名 ds-d4 的 `general:global:19` / `18`、qw-d4 的 `general:global:25` / `22`，另有 advisory `unconsumedDefense`；qw-d4 另有一次缺 `single:7:opening:0` verdict 的 2 条拒绝（该键已在当轮之前的欠账行里列出）。

收尾独立重算（零 LLM，只读）：r0 三臂副本 8 个臂-格各 20/20 逐字节一致；四格 64 个计划文件 `computePlanId` 全部相等；8 个 salvage r1 层中 7 个 `parentPlanId == r0.planId`，qw-d7 的 `single.4.r1.json` 是未改的 r0 副本；FREEZE 314 个文件里 14 个不一致，全部是本轮重写的 treatment d4 运行时旁档，shared-r0 + control-r1 202 个文件全部成立；台账 42 行、仅两个允许模型，本轮 2 行 args 与 attempt 2 逐字相同、旁档哈希相符、带 `capException`，累计 249 + 60 = 309 ≤ 340。prompt 差集仍只在两个声明段（本轮相对 attempt 2 只变 `## sequenceOutcome`）。`T-vs-C` / `T-vs-R0` 四格 missing；三格 `C-vs-R0` 从原始 `summary.perGame` 重算与执行侧逐项相等（只作估计器对账）。过程读数只取 turn-only totals/byKind、gross `damageToOpponent` 与三态分母；归档 `process-readouts` 的 `REPORT.md` 仍是修复前渲染，逐规则块不作结论。

报告：[PROTOCOL-CLOSURE-REPORT.md](../../../../packages/gi-agent/output/decision-value-counterfactual-20261110/PROTOCOL-CLOSURE-REPORT.md)；执行记录：[REAL-PROTOCOL-SMOKE.md](../../../../packages/gi-agent/output/decision-value-counterfactual-20261110/REAL-PROTOCOL-SMOKE.md)；准入裁决：[PROTOCOL-CLOSURE-VERIFICATION.md](../../../../packages/gi-agent/output/decision-value-counterfactual-20261110/PROTOCOL-CLOSURE-VERIFICATION.md)。

## Alternatives considered

- **增加 reflect 轮次或换更强模型让 treatment 封出**：不采用。轮次与模型是预注册变量，中途改动等于改实验；轮次耗尽是 `adoptionFriction` 的读数，不是要抹平的噪声。
- **收尾覆盖闸放宽或自动补 `keep`**：不采用。欠账必须由模型自己还；自动补 `keep` 会把「未复核」伪装成「已复核」，也会让覆盖闸失去意义。提前回注只改可见时机与完整度，不放宽判据。
- **自动把 `general:47` 改写成 `general:global:47`**：不采用。那会替模型做语义选择（跨层同 priority 时可能指错层）；只给候选与形态事实，命令仍整批拒绝。
- **把 salvage 树当封出或手工补 `portfolio.r1.json`**：不采用。salvage 不是合法定稿，补 manifest 会污染身份与谱系审计，也会把生成失败伪装成方案效果。
- **用 `C-vs-R0` 或其它批次的读数代替主比较**：不采用。`C-vs-R0` 是并列比较、且四格起草版本不同；主比较缺格就记 missing。
- **扩大样本或启用 E / ISMCTS**：不采用。主比较不可估时扩样只会重复 0 封出；E 的前置条件（离线估值能稳定区分路线）没有满足。

## Consequences

- 协议摩擦的**文本可执行性**提高了：欠账在还有轮次时可读完，锚点错误在同一条命令内可改对；但本轮真实运行没有因此封出，说明剩余瓶颈不在这些文本，而在 D 层对「规则仍在时浪费实例」的合法阻断与 verdict 覆盖。
- 封出率与配对结论保持 **0/4 / missing**；不改写为「方案无效」或「模型不变强」，也不据此扩大样本。
- control 臂与两开关 `off` 的行为由静态护栏与字节比较钉住；`--route-audit` 旧文案不变；轮次、采样、证据、预算一律未动，预算例外只对点名单元生效并逐条入账。
- 下一轮的前置工作明确：先减少 D 层的合法阻断（`generatedButUnusedDice` 与不完整 verdict 覆盖），再按同一预注册重跑；在此之前不写方向性结论。
