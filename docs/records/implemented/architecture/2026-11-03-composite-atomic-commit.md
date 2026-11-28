# Agent Note: 复合策略的原子提交与整包绑定

Status: implemented — 复合候选只能经 `composite_rewrite` 的原子 `atomicSet` 提交；合并 planId 与审计绑定不符即整组拒绝，旧 patch / 旧分支逐字节兼容。

## Problem

P0-1 关闭了「复合包读数被当成 opening 改写授权」的通道，但复合策略本身仍没有提交单位：一次复合改动跨多个 patch，授权只绑首条 `revise_opening` 的 entries 摘要，规则与时序部分没有任何绑定；审计写下的 `openingBindings` 只有 section / candidateRef / planId / entriesSha256，没有整包 hash。结果是「批准的候选」与「提交的计划」不是同一个对象，逐条 patch 又允许部分落地。

## Decision

- **新增分支 `composite_rewrite`**（枚举追加在 `ROUTE_AUDIT_BRANCHES` 末尾，旧输入不会出现该值，因此向后兼容）。它只接受**包级**候选（`candidateSource=frozen-composite-plan` 或候选自带 `frozenPlan`），并保留与 `opening_rewrite` 同一套授权三分：flip 闸通过 + `mechanism-shift` / `mechanism-flag` + `favourableToCandidate=true`。此外要求受测整包的 diff 含 opening 之外的**实质机制轴**（`rules` / `phases` / `selectCard` / `values` / `budget` / `fallback`）：只改 opening 的冻结包不是复合包。`opening_rewrite` 对包级候选仍恒不授权（P0-1 不放宽）。
- **审计机械派生 `candidatePlanBinding`**：`{sha256, planId, parentPlanId, diffSummary}`，字段与报告的 `frozenPlan` 同源，模型不可提交该键。旧旁档缺 `parentPlanId` 或身份形态非法一律不授权（不猜测）。
- **原子提交 `atomicSet`**：patch 命令新增可选 `atomicSet{planId, candidatePlan?}`。服务端合并整组 ops、经与全量稿同一份 finalize 收尾后按 `computePlanId` 重算；与声明不符即**整组拒绝、工作树不动**（无部分应用），相符才推进并写内容寻址的 `patchSetId`。`composite_rewrite` 的首改必须是**一条**带 `atomicSet` 的 patch：`atomicSet.planId` 等于审计绑定的候选 planId，`candidatePlan` 与绑定逐字段（canonical JSON）相等——只抄一节 opening 的合并结果必然重算不出受测 planId。原子提交的 op 上限独立（128），普通 patch 仍按 `--max-patch-ops` 限流。
- **整包绑定的校验分工**：`planId` 是内容身份（服务端重算），`parentPlanId` 必核——必须等于被替换计划（portfolio 为该层合并前工作树）的 planId，不同父代即使合并 planId 相同也整组拒绝；审计层的 `candidatePlanBinding.parentPlanId` 同样必须等于该层基线 planId（证据缺基线即不授权）。`sha256` / `diffSummary` 是受测候选的**声明回抄**（首改闸与审计绑定逐字段比对），提交时**不重新哈希**计划文件字节。
- **服务端候选 payload（避免转录错误）**：probe 在报告里携带受测候选的 canonical ops、`opsSha256` 与 tested `predictions`，route-audit 把它们并入 `candidatePlanBinding`。`composite_rewrite` 首改可声明 `atomicSet.useCandidateOps=true` + `candidateOpsSha256`：harness 从审计绑定取出整组 ops 与 predictions 应用（模型不得传 `ops`），模型自己的不同 predictions 在预检阶段拒绝。手写 ops 模式保留，但候选改了 predictions 时必须逐字提交同一组 predictions——真实确认里正是「三条 ops 逐字正确、predictions 不同」导致 merged planId ≠ 受测；该反例已进测试。reflection 的 `patchSets[]` 记录 `useCandidateOps` / `candidateOpsSha256`。
- **exact-package 锁**：任何带 `candidatePlan` 的 accepted 原子提交（`useCandidateOps` **或手写**）都使受测树成为最终树——下一命令只允许 bare final；patch / switch_route / 全量 draft-final 在改树前拒绝并提示新开预注册，final 后的树必须保持 accepted planId（`revisedPredictions` 等会导致 planId 漂移的收尾被拒）。这些拒绝是**免费重试**（与 check 的 freeRetry 共用每 run 有界计数器），模型可在同一轮改交 bare final，重复同一违规仍消耗轮次。裸 `atomicSet`（无 candidatePlan）只是原子性机制，不锁，局部 patch 规则不变。
- **bare final 缺尾 `}` 的受限修复**：真实确认里模型交了 bare final + 24 条 verdict、只在末尾少 1 个 `}`。parse 通道只在「整段原文只缺若干 `}` 且补齐后解析结果为 `action:"final"`」时追加缺失的 `}` 再解析（保留全部字符，不删字段、不改值、不去尾文）；随后仍执行原 JSON schema、scoped verdict coverage 与 exact-lock 检查。非 final 对象、尾部散文、未闭合数组/字符串、多余 `}` 一律不救；完整合法 JSON 行为不变。prompt 给出最小 final 骨架且明写 no revisedPlan / revisedPredictions。
- **accepted 独立留痕**：原子提交成功推进工作树时**立即**写 `accepted-patchset` sidecar（单树 `<out>.accepted-patchset.json` / portfolio `<out>/accepted-patchset.json`，schema `AcceptedPatchSetV1`；含 patchSetId、merged planId、basePlanId、layer、useCandidateOps/candidateOpsSha256、candidatePlanBinding 与全部 patchSets）。写入 = 临时文件 + rename；它不经过 plan-landing，turn-cap salvage 重写 reflection 时既不覆盖也不删除；最终 reflection 的 `patchSetId`/`patchSets` 与之并存。
- **`candidatePlan` 的分支归属**：只有 `composite_rewrite` 的**首改**可以携带；`keep` / `local_revision` / `opening_rewrite` / `route_switch` / `full_reauthor`（以及改树之后的任何 patch）携带它一律在合并前拒绝、工作树不动。裸 `atomicSet`（无 `candidatePlan`）只是原子性机制，其它分支仍可用。
- **portfolio 归属**：`composite_rewrite` 在 portfolio 下必填 `targetLayer`，且整组 op（`layer` 键或 `ruleRef` 层前缀）都必须落在该层；原子提交本身只寻址一棵树，触及多层即拒绝。
- **谱系与留痕**：沿用 `plan-lineage.ts` 的双字段口径——`parentPlanId` = 被替换计划、`derivedFromPlanId` = 合并前工作树（两者是同一棵树时省略 derived）。reflection sidecar 新增 `patchSetId` / `patchSets[]`（含 `basePlanId`、`opsCount`、目标层与整包 `candidatePlan`）；无原子提交时不写这些键，旧产物形状不变。

## 技术细节

- `plan-patch.ts`：`parsePlanPatchAtomicSet`（严格形状：12-hex planId、64-hex sha256、parentPlanId、非负叶数 diffSummary、未知键拒绝）、`atomicPatchSetIdOf`（`patchset-<sha256(basePlanId + planId + ops) 前 16 hex>`，同输入同 id）、`atomicSetCommitOf`（声明 planId / candidatePlan.planId 与合并后重算值同判）。
- `cli/route-audit.ts`：`composite_rewrite` 分支校验、`candidatePlanBindingOf` / `candidatePlanBindingCanonicalOf` / `compositeCandidateAuthorises`、首改闸（atomicSet 必填、planId 与 candidatePlan 绑定、section 覆盖、portfolio 单层）。patch 可见面新增 `ruleRef` 与 `atomicSet`，`routeAuditOpLayerOf` 统一从 `layer` 键或 ruleRef 层前缀取层。
- `cli/run-plan-reflect.ts`：`applyPatchCmd` 两条路径都在**推进工作树之前**调 `atomicSetCommitOf`（单树：finalize 之后；portfolio：逐层 finalize 之后），并在成功后记录 patchSet；`atomicSet` 命令的 `predictions` 参与合并（否则受测候选的 predictions 无法复现），普通 patch 的 `predictionsOverride` 行为不变。`applyRouteAudit` 把 `atomicSet` 一并递进闸。
- `cli/agent-loop.ts`：patch 命令与漏 action 的抢救路径都原样透传 `atomicSet`；协议提示的 branch 列表加 `composite_rewrite`。
- prompt：`route-audit-reflect.md` 增分支行与「Composite package commits」节；`harness-patch-reflect.md` 增「Atomic commit: the `atomicSet` key」节。`plan-prompts.test.ts` 的 PATCH 四值与 SCRIPT_ON 的 patch 四值按新字节重钉，非 patch 的 10 条 sha 零变化。

## Alternatives considered

- **新增独立命令 `composite_commit`**：与 `patch` 共用 op 解析、finalize、校验、回执与回注，独立命令只会复制一条通道并让「一次命令一种语义」的模型指令面变大；选在 patch 上加 `atomicSet`。
- **按多条 patch 逐段提交复合包**：这正是缺陷本身（部分落地 + 无整包绑定）；原子提交把「整组一次落地」写进协议。
- **用受测计划文件 sha256 直接比对合并树**：合并产物是语义树而非冻结文件字节（createdAt / sampling / 序列化差异），文件 hash 无法由模型复现；改用内容寻址 planId 作为绑定主键，sha256 只作受测文件溯源（审计绑定与 `candidatePlan` 回抄）。
- **给复合分支单独一套 flip / 方向判定**：判定口径与 opening 候选同源，放宽或复制都会让同一份读数出现两套结论；只增加「整包 + 实质轴 + 原子提交」三项必要条件。
- **把派生谱系写成 `parentPlanId` = 合并前工作树**：旧口径正是 D10 的缺陷（父链落在无文件的中间树上）；沿用双字段口径，`derivedFromPlanId` 承载工作树。

## Consequences

- 复合候选第一次有了可核对的提交单位：批准对象（`candidatePlanBinding`）与提交对象（`atomicSet` 合并后 planId）必须内容相等，否则整组拒绝且工作树不变。
- 旧输入（无 `atomicSet` 的 patch、不含 `composite_rewrite` 的审计、旧的单字段 opening 授权）逐字节不变；新增键只在用到时出现。
- 原子提交要求模型把整包 op 一次写全，回合内载荷更大；上限 128 只防无界载荷，不改变任何判定。
- 谱系在首改即整包时只写 `parentPlanId`（合并前工作树就是被替换计划，写 derived 会自指）；只有当合并前确有中间工作树时才写 `derivedFromPlanId`。
- 本轮不跑真实 LLM、不跑对局、不改旧 output；验收全部是单测与源码级接线断言。
