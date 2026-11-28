// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * 产物落盘闸（author P2-3 / reflect P2-4；单文件 + portfolio 目录两种形态共用一套语义）。
 *
 * **背景（`mon d7 t1` 实测的产物自相矛盾）**：`.harness.json` 记
 * `terminatedBy=failed` + 进程 exit 1，同一 `--out` 路径上却留着可用 plan
 * （有有效 planId）——旧实现把 sidecar **先于**产物判定无条件写出（失败路径照写
 * `*.harness.json` / `*.transcript.jsonl`），失败分支只是 `return`：**既不写
 * plan、也不清理该路径上既有的 plan 文件**。于是「本次失败记录 + 上一代/并发进程的
 * 可用产物」在同一路径共存。消费方以文件存在为成功闸（`output/` 各实验目录的
 * `run.sh` 里 `[ -f "$x" ] || continue` 即此口径），残留产物会被当成本次产物采信——语义自相矛盾
 * 且不可从产物本身分辨（失败 sidecar 里没有任何「本 run 是否写出过 plan」的记录）。
 *
 * 本模块把「产物落盘 + sidecar 落盘 + 退出码」收成一处（`landPlanArtifacts` 为唯一
 * 产物写出/清理点），语义：
 * - **`failed` ⇒ 不落盘**：不写 plan；产物路径上既有 plan 文件一并删除（删除后
 *   「文件存在」重新等价于「本次成功」，`[ -f ]` 成功闸恢复可信）。`.harness.json`
 *   / `.transcript.jsonl` / `.replay-report.json` / `.prompt.txt` / `.reflection.json`
 *   照常写出或保留（失败与过程是诊断证据），并在 sidecar 里标
 *   `planWritten: false` / `salvage: false`。
 * - **`turn_cap_draft` ⇒ 落盘但显式标注 salvage**：轮次耗尽采用最后一个通过校验的
 *   draft（含 reflect `--patch` 在循环之后把它强制改写成 `turn_cap_draft` 的兜底合成）
 *   是既有口径（不阻断产物），但产物必须自证「未经 final 定稿」：plan JSON 的
 *   `sampling.salvage = true` + sidecar 的 `salvage: true` 双点标注。**标注不再改变
 *   planId**（2026-09-20 H12 口径：`computePlanId` 剔除 planId/parentPlanId/createdAt
 *   **+ `sampling`**；2026-10-26 起还剔除谱系键 `derivedFromPlanId`——生成侧谱系/元数据
 *   不是行为内容）；此处仍按标注后内容**重算** planId，
 *   保持「文件内 planId 与**行为内容**一致」这一不变量（`plan:validate` 的 computedPlanId
 *   机检、`plan:ablate` 的 planId 重算都依赖它；重算对 sampling-only 的改动是恒等操作）。
 *   portfolio 目录形态逐层标注 + 逐层重算（在 `finalizeMerged` 之后执行——标注函数是
 *   收尾最后一步）。
 * - **`final`**：正常落盘，不标 salvage（旧产物无该键 ⇒ 读侧缺省 false）。
 *
 * **失败路径的删/留判定（逐路径）**：
 * | 形态 | 路径 | 失败（不落盘）时 |
 * | --- | --- | --- |
 * | 单文件 | `<out>` | **删**（本次本会写出的产物；既有文件 = 非本次产物） |
 * | 单文件 | `<out>.harness.json` / `.transcript.jsonl` / `.replay-report.json` / `.reflection.json` / `.prompt.txt` | 留（sidecar = 诊断证据） |
 * | portfolio 目录 | `<out>/plans/general.<tag>.json`、`<out>/plans/single.<label>.<tag>.json` | **删**（本次本会写出的产物）；若该路径**同时**是 manifest 引用的输入（原位重跑同 tag）则**留**（`isInput`；删它会让输入 manifest 悬空，比残留更坏） |
 * | portfolio 目录 | `<out>/portfolio.json` | 留（**输入 manifest 本身**：本 run 启动时经 `--portfolio` 读入，成功时才作为更新产物重写；删它会让整条 portfolio 管线断在下一轮） |
 * | portfolio 目录 | `<out>/reflect.*`（harness / transcript / replay-report / prompt / reflection） | 留（sidecar = 诊断证据） |
 *
 * 兼容：`planWritten` / `salvage` 是 HarnessStats 的**增量可选键**，旧 sidecar 无之
 * ⇒ 读侧按 n/a / false 处理（判据 `plan.sampling?.salvage === true`）。
 *
 * ⚠️ 并发边界：两个进程写同一 `--out` 时，后结束的失败进程会删掉成功进程的产物。
 * 同一路径并发起草本就不受支持（sidecar 互相覆盖，`mon d7 t1` 的日志交错即此形态）；
 * 重试请在观察到失败之后再发起（`author-retry.sh` 即此顺序）。
 */

import { mkdir, rm, writeFile } from "node:fs/promises"
import { basename, dirname } from "node:path"
import { computePlanId } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { AgentLoopOutcome, HarnessStats } from "./agent-loop.js"
import { assessArtifactQuality, hasPotentiallyExecutableInitialAction } from "./artifact-quality.js"
import type { ArtifactPortfolioInput, ArtifactQualityAssessment, ArtifactQualityInput } from "./artifact-quality.js"

/** 失败路径清理既有产物的结果 */
export interface StaleArtifactRemoval {
  /** 该路径上确有一个 plan 文件被删除 */
  removed: boolean
  /** 删除失败的原因（权限等）；有值时该路径可能仍有非本次产物，调用方必须告警 */
  error?: string
}

/**
 * 删除 `out` 处既有的 plan 文件（本 run 未产出却留在该路径的产物）。
 * 不存在（ENOENT）= 无既有产物，不是错误；其它错误如实回报由调用方告警。
 */
export async function removeStalePlanArtifact(out: string): Promise<StaleArtifactRemoval> {
  try {
    await rm(out)
    return { removed: true }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { removed: false }
    return { removed: false, error: e instanceof Error ? e.message : String(e) }
  }
}

// ── 落盘闸通用核（单文件 / 目录多产物共用） ─────────────────────────────

/**
 * 本次 run 的产物条目（单文件形态一条；portfolio 目录形态逐层一条）：
 * - `plan` 有值 = 本 run 产出该产物（成功路径写出；salvage 形态下逐条标注 + 重算 planId）；
 * - `plan` 缺省 = 本 run 未产出该产物 ⇒ 该路径上的既有文件按遗留产物清理。
 *
 * 成功写出清单与失败清理清单**同源**（同一数组），故二者不可能脱节。
 */
export interface LandingProduct {
  /** 产物文件路径（调用方拼好；目录形态逐层各一条） */
  path: string
  /** 本次 run 要写出的内容；undefined = 本 run 未产出（失败路径恒缺省） */
  plan?: GamePlanV1
  /**
   * 该路径**同时是本 run 读入的输入**（portfolio manifest 引用的上一代计划文件——
   * 原位重跑同一 tag 时产物路径与输入路径重合）⇒ 失败清理跳过它：
   * 删掉会让输入 manifest 悬空（比「路径上残留旧产物」更坏的失效）。
   * 成功路径不受影响（照常覆盖写出）。
   */
  isInput?: boolean
}

/** 落盘闸结论（author / reflect 共用形状） */
export interface PlanLandingResult {
  /** 本 run 是否写出产物（失败路径恒 false） */
  planWritten: boolean
  /** 产物是否为「轮次耗尽 / patch 兜底」的兜底落盘（true ⇒ 双点标 salvage） */
  salvage: boolean
  /** 正式准入结果；turncap 可写诊断文件，但恒 false */
  admissible: boolean
  /** 与 admissible 互补：产物只能用于诊断 */
  diagnosticOnly: boolean
  /** 终止状态、复核范围与行为质量的完整判定 */
  quality: ArtifactQualityAssessment
  /** 进程退出码：正式准入 0；失败或仅诊断产物 1 */
  exitCode: 0 | 1
  /** 失败路径上被清掉的既有产物路径（无既有产物 = 空数组） */
  removedPaths: string[]
  /** 逐路径清理失败的原因（有值时该路径可能仍有非本次产物，调用方必须告警） */
  removeErrors: Array<{ path: string; message: string }>
  /** 因「同时是本 run 的输入」而跳过清理的产物路径（失败路径上可能残留非本次产物） */
  keptInputPaths: string[]
  /** 实际写进产物的放行留痕（`sampling.adoptionNote`）；未标注 ⇒ 缺省（旧产物形态） */
  adoptionNote?: string
  /** 实际落盘的产物（salvage 形态下为标注 + planId 重算后的对象；失败路径 = 空数组） */
  written: Array<{ path: string; plan: GamePlanV1 }>
}

/** author agentic 落盘结果（调用方据此打印中文行 / 决定退出码） */
export interface AgenticLanding extends PlanLandingResult {
  /** 失败路径上删掉的既有产物（无既有产物 = false）；= `removedPaths.length > 0` */
  removedPriorArtifact: boolean
  /** 第一条清理失败的原因（= `removeErrors[0]?.message`） */
  removeError?: string
  /** 实际落盘的 plan（单文件形态 = `written[0]?.plan`） */
  plan?: GamePlanV1
}

/** 单产物落盘结果 → author 形状（兼容既有调用点：removedPriorArtifact / removeError / plan） */
function toAgenticLanding(r: PlanLandingResult): AgenticLanding {
  return {
    ...r,
    removedPriorArtifact: r.removedPaths.length > 0,
    ...(r.removeErrors[0] !== undefined ? { removeError: r.removeErrors[0].message } : {}),
    ...(r.written[0] !== undefined ? { plan: r.written[0].plan } : {}),
  }
}

/**
 * salvage 标注：`sampling.salvage = true`（schema 见 game-plan-v1.ts）+ **planId 重算**。
 *
 * 2026-09-20（H12）：`sampling` 已退出 `computePlanId` 的内容寻址 ⇒ 本函数的重算对
 * **行为内容**是恒等操作（planId 不因标注而变）；重算保留的理由是「文件内 planId 与
 * 行为内容一致」这条不变量本身——legacy 产物里可能带着旧口径算出的 planId，落盘前
 * 用当前口径归一。
 *
 * `sampling` 在 agentic 路径上必然存在（`prepareCandidate` / `finalizeMerged` 无条件写
 * temperature），故 spread 不会丢字段；缺省分支只补 salvage，不伪造 temperature。
 */
export function markSalvagePlan(plan: GamePlanV1): GamePlanV1 {
  // agentic 产物必经 prepareCandidate ⇒ sampling 与其 temperature 必然存在；
  // 缺省分支只为 legacy/异常形态防守（此时只补 salvage，**不伪造** temperature——
  // 类型上以 cast 表达该分支，运行时不落 temperature 键）。
  const sampling = plan.sampling ?? ({} as NonNullable<GamePlanV1["sampling"]>)
  const marked: GamePlanV1 = {
    ...plan,
    sampling: { ...sampling, salvage: true },
  }
  marked.planId = computePlanId(marked)
  return marked
}

/**
 * 放行留痕标注：`sampling.adoptionNote = <note>`（L1-4 解决方案 1 的强度闸留痕）+ planId 重算。
 *
 * 语义（与 `markSalvagePlan` 同族、同一处纪律）：
 * - **增量可选键**——只有调用方显式给了 note（reflect 的 `--strength-gate on` 且 verdict =
 *   inconclusive）才写；缺省不写 ⇒ 旧产物与新 off 臂产物逐字节不变，读侧按 n/a
 *   （判据 `plan.sampling?.adoptionNote`）。
 * - `sampling` 不参与 `computePlanId` 内容寻址（H12，2026-09-20）⇒ 本标注**不改 planId**
 *   （重算只为维持「文件内 planId 与行为内容一致」的不变量；对 sampling-only 改动是恒等操作）。
 * - 与 `plan:gate` 的「实用档放行但留痕」同纪律：verdict 落进**产物本身**，不依赖外部报告文件。
 */
export function markAdoptionNotePlan(plan: GamePlanV1, note: string): GamePlanV1 {
  const sampling = plan.sampling ?? ({} as NonNullable<GamePlanV1["sampling"]>)
  const marked: GamePlanV1 = {
    ...plan,
    sampling: { ...sampling, adoptionNote: note },
  }
  marked.planId = computePlanId(marked)
  return marked
}

/**
 * 弃牌自相残杀留痕：`sampling.discardBurnRisk = [defId…]`（③，2026-10-10）+ planId 重算。
 *
 * 语义（与 `markSalvagePlan` / `markAdoptionNotePlan` 同族、同一处纪律）：
 * - **落盘前检查点的唯一留痕点**：`checkDiscardBurn`（`fields-lint.ts`）算出非空差集、
 *   而回注预算已用尽（或调用方已无下一次尝试）时，产物必须自证「这棵树落盘时仍带着
 *   会被自己的调和弃牌选择器烧掉的依赖牌」——不能只留一行 console。
 * - **增量可选键**：无风险（差集为空）⇒ 调用方根本不调本函数 ⇒ 旧产物与无风险臂产物
 *   **逐字节不变**，读侧按 n/a（判据 `plan.sampling?.discardBurnRisk`）。
 * - `sampling` 不参与 `computePlanId` 内容寻址（H12，2026-09-20）⇒ 本标注**不改 planId**
 *   （重算只为维持「文件内 planId 与行为内容一致」的不变量；sampling-only 改动是恒等操作）。
 * - 值 = 升序去重的 defId 数组（机器可读；人读留痕是同一处的
 *   `discardBurnRiskWarningLine` 中文 console 行）。
 */
export function markDiscardBurnRiskPlan(plan: GamePlanV1, defIds: readonly number[]): GamePlanV1 {
  const sorted = [...new Set(defIds)].sort((a, b) => a - b)
  const sampling = plan.sampling ?? ({} as NonNullable<GamePlanV1["sampling"]>)
  const marked: GamePlanV1 = {
    ...plan,
    sampling: { ...sampling, discardBurnRisk: sorted },
  }
  marked.planId = computePlanId(marked)
  return marked
}

/**
 * 弃牌自相残杀留痕的**中文 console 行**（单一措辞来源：author / reflect / portfolio 三条
 * 落盘路径共用；与产物键 `sampling.discardBurnRisk` 同点写出，二者必须同时出现）。
 */
export function discardBurnRiskWarningLine(defIds: readonly number[]): string {
  const sorted = [...new Set(defIds)].sort((a, b) => a - b)
  return `⚠️ 弃牌自相残杀风险：本树的调和 discard 选择器仍可能弃掉树自己引用的牌 ${sorted.join(", ")}`
    + `（回注预算已用尽/已无下一次尝试，按现状落盘；产物已留痕 sampling.discardBurnRisk=${JSON.stringify(sorted)}）`
    + `——修法：把这些 defId 加进 then.discard.forbid_def_ids，或改用 duplicates_only: true，或用 allow_def_ids / allow_tags 把它们排除出可弃集合`
}

/** harness sidecar（`<out>.harness.json` + `<out>.transcript.jsonl`）落盘；失败路径同样落（诊断证据）
 *
 * `base` 缺省 = `out`（单文件形态 ⇒ `<out>.harness.json`）；portfolio 目录形态传
 * `join(outDir, "reflect")`（⇒ `<outDir>/reflect.harness.json`，与既有产物名逐字节一致）。
 */
export async function writeHarnessSidecars(
  out: string,
  outcome: { stats: HarnessStats; turns: readonly unknown[] },
  opts?: {
    base?: string
    /**
     * B4（2026-11-09）：**按代次/attempt 另行留存一份**的命名后缀（如 `r2` / `r2.a1`）。
     * 给出时除固定路径外再写 `<base>.<retainAs>.harness.json`（**同内容**）。
     *
     * 动因：固定路径 `reflect.harness.json` 会被同模型的下一代与同代的下一次 attempt 覆盖，
     * v40 现场因此只剩 40 份 r4、r1–r3 的 120 份不可恢复。留存副本是唯一事后可分组的口径；
     * 缺省不传 ⇒ 产物与旧版**逐字节一致**（旧调用点零影响）。
     *
     * 只留存 harness（体积小）；transcript 仍只在固定路径，避免每代复制整份对话——
     * 需要逐代 transcript 的实验应显式在 `--out` 分目录，而不是靠 sidecar 留存。
     */
    retainAs?: string
  },
): Promise<void> {
  const base = opts?.base ?? out
  await mkdir(dirname(base), { recursive: true })
  const payload = `${JSON.stringify(outcome.stats, null, 2)}\n`
  await writeFile(`${base}.harness.json`, payload, "utf-8")
  if (opts?.retainAs !== undefined && opts.retainAs.length > 0) {
    await writeFile(`${base}.${opts.retainAs}.harness.json`, payload, "utf-8")
  }
  // 思维链另行落档（2026-09-21）：turn record 的 `reasoning` 键（agent-loop 尾部增量键）
  // **不进 transcript**——剥除后序列化，transcript 字节形态与此前逐字节一致；
  // 有任何一轮带思维链时另写 `<base>.reasoning.jsonl`（纯落档，零判定变化；
  // 无思维链 ⇒ 不写该文件、也不留空文件）。
  const reasoningLines: string[] = []
  const transcriptBody = outcome.turns
    .map((t) => {
      const rec = t as Record<string, unknown>
      if (typeof rec.reasoning !== "string" || rec.reasoning === "") return JSON.stringify(t)
      const { reasoning, ...rest } = rec
      reasoningLines.push(JSON.stringify({ ...rest, feedback: undefined, raw: undefined, reasoningChars: reasoning.length, reasoning }))
      return JSON.stringify(rest)
    })
    .join("\n")
  await writeFile(`${base}.transcript.jsonl`, `${transcriptBody}\n`, "utf-8")
  if (reasoningLines.length > 0) {
    await writeFile(`${base}.reasoning.jsonl`, `${reasoningLines.join("\n")}\n`, "utf-8")
  }
}

/**
 * 落盘闸通用核（唯一产物写出 / 清理点；语义见文件头）：
 * - 逐产物判定：有内容的写出（salvage 形态逐条标注重算），无内容的不写；
 * - **一个产物都没内容**（= 本 run 失败）⇒ 逐产物清理该路径上的既有文件
 *   （`isInput` 的跳过并回报），使「文件存在」重新等价于「本次成功」；
 * - `onLanded` 在 sidecar 写出**之前**回调（调用方在此把结论写回 `stats`，sidecar 与
 *   产物同点装配）；`writeSidecars` 成败都调（失败 = 诊断证据）；
 * - `afterWrite` 只在成功路径调用（manifest / reflection sidecar 等派生产物）。
 *
 * 允许产物整体产出或整体缺席（同源产物）；混合形态按逐产物判定（不抛错）。
 */
function artifactQualityShape(products: readonly LandingProduct[]): Pick<ArtifactQualityInput, "plan" | "portfolio" | "initialActionExecutable"> {
  const plans = products.filter((p): p is LandingProduct & { plan: GamePlanV1 } => p.plan !== undefined)
  if (plans.length === 1) return { plan: plans[0].plan }
  const general = plans.find((p) => basename(p.path).startsWith("general."))
  if (general) {
    const portfolio: ArtifactPortfolioInput = {
      general: general.plan,
      singles: plans.flatMap((p) => {
        const match = /^single\.([^.]+)\./.exec(basename(p.path))
        return match ? [{ label: match[1], plan: p.plan }] : []
      }),
    }
    return { portfolio }
  }
  return { initialActionExecutable: plans.length > 0 && plans.every((p) => hasPotentiallyExecutableInitialAction({ plan: p.plan })) }
}

export async function landPlanArtifacts(opts: {
  products: readonly LandingProduct[]
  /** salvage 形态：落盘的每一条都标 `sampling.salvage` + 按其内容重算 planId（不落盘时忽略） */
  salvage: boolean
  /**
   * 放行留痕（L1-4 强度闸）：给了 ⇒ 落盘的每一条都标 `sampling.adoptionNote`（增量可选键；
   * 缺省 = 旧产物形态，读侧按 n/a）。与 salvage 可叠加（两个标注都进 sampling，planId 不变）。
   */
  adoptionNote?: string
  /** 额外质量输入；scope / coverage 由 author、reflect 或 orchestrator 提供 */
  quality?: Omit<ArtifactQualityInput, "plan" | "portfolio" | "terminatedBy">
  /** 落盘结论回调（在 `writeSidecars` 之前调用；用于把 planWritten/salvage/quality 写回 sidecar 数据源） */
  onLanded?: (r: { planWritten: boolean; salvage: boolean; admissible: boolean; diagnosticOnly: boolean; quality: ArtifactQualityAssessment }) => void
  /** sidecar 写出（成败都调：失败 = 诊断证据）；调用时 `onLanded` 已写回结论 */
  writeSidecars?: () => Promise<void>
  /** 成功路径的额外写出（portfolio manifest / 反思 sidecar 等）；失败不调 */
  afterWrite?: (written: ReadonlyArray<{ path: string; plan: GamePlanV1 }>) => Promise<void>
}): Promise<PlanLandingResult> {
  const written: Array<{ path: string; plan: GamePlanV1 }> = []
  for (const p of opts.products) {
    if (p.plan === undefined) continue
    // 标注序：先 adoptionNote（放行留痕）再 salvage（兜底落盘），两者都进 `sampling`；
    // 各自重算 planId，而 `sampling` 不进内容寻址 ⇒ 两次重算都是恒等操作，序不影响结果。
    let plan = p.plan
    if (opts.adoptionNote !== undefined) plan = markAdoptionNotePlan(plan, opts.adoptionNote)
    if (opts.salvage) plan = markSalvagePlan(plan)
    written.push({ path: p.path, plan })
  }
  const planWritten = written.length > 0
  const salvage = planWritten && opts.salvage
  const quality = assessArtifactQuality({
    ...artifactQualityShape(opts.products),
    ...opts.quality,
    terminatedBy: !planWritten ? "failed" : salvage ? "turn_cap_draft" : "final",
  })

  const removedPaths: string[] = []
  const removeErrors: Array<{ path: string; message: string }> = []
  const keptInputPaths: string[] = []
  if (planWritten) {
    for (const w of written) {
      await mkdir(dirname(w.path), { recursive: true })
      await writeFile(w.path, `${JSON.stringify(w.plan, null, 2)}\n`, "utf-8")
    }
  } else {
    for (const p of opts.products) {
      if (p.isInput === true) {
        keptInputPaths.push(p.path)
        continue
      }
      const removal = await removeStalePlanArtifact(p.path)
      if (removal.removed) removedPaths.push(p.path)
      if (removal.error !== undefined) removeErrors.push({ path: p.path, message: removal.error })
    }
  }

  const result: PlanLandingResult = {
    planWritten,
    salvage,
    admissible: quality.admissible,
    diagnosticOnly: quality.diagnosticOnly,
    quality,
    exitCode: quality.admissible ? 0 : 1,
    removedPaths,
    removeErrors,
    keptInputPaths,
    ...(planWritten && opts.adoptionNote !== undefined ? { adoptionNote: opts.adoptionNote } : {}),
    written,
  }
  opts.onLanded?.({ planWritten, salvage, admissible: quality.admissible, diagnosticOnly: quality.diagnosticOnly, quality })
  if (opts.writeSidecars !== undefined) await opts.writeSidecars()
  // turncap / scope incomplete 等诊断产物可写 plan 和 sidecar，但不得推进 manifest 或正式派生产物。
  if (quality.admissible && opts.afterWrite !== undefined) await opts.afterWrite(written)
  return result
}

// ── author 路径（P2-3） ─────────────────────────────────────────────────

/**
 * author agentic 产物落盘（语义见文件头）。落盘结果同时写回 `outcome.stats.planWritten`
 * / `outcome.stats.salvage`——sidecar 与产物同点装配，二者不可能再脱节。
 */
export async function landAgenticPlan(out: string, outcome: AgentLoopOutcome<GamePlanV1>): Promise<AgenticLanding> {
  // failed 恒不落盘（即便带 result 也按失败处置：失败语义优先于产物可用性）
  const plan = outcome.status === "failed" ? undefined : outcome.result
  const r = await landPlanArtifacts({
    products: [{ path: out, ...(plan !== undefined ? { plan } : {}) }],
    salvage: outcome.status === "turn_cap_draft",
    onLanded: (x) => {
      outcome.stats.planWritten = x.planWritten
      outcome.stats.salvage = x.salvage
      outcome.stats.artifactQuality = x.quality
      outcome.stats.admissible = x.admissible
      outcome.stats.diagnosticOnly = x.diagnosticOnly
    },
    writeSidecars: () => writeHarnessSidecars(out, outcome),
  })
  return toAgenticLanding(r)
}

// ── reflect 路径（P2-4） ────────────────────────────────────────────────

/**
 * salvage 落盘形态判据：`terminatedBy === "turn_cap_draft"`（轮次耗尽采用最后通过校验的
 * draft，或 reflect `--patch` 的兜底合成）。
 *
 * ⚠️ 判据取 **`stats.terminatedBy`** 而非 `AgentLoopOutcome.status`：reflect 的 patch
 * 兜底是在循环**之后**才把 `stats.terminatedBy` 重设为 `"turn_cap_draft"` 并合成产物
 * （`run-plan-reflect.ts`），此时 `outcome.status` 仍是循环返回的 `"failed"`——
 * 以 `outcome.status` 判定会把「兜底落盘」误判成失败（不落盘 + 删产物）。
 */
export function salvageLandingRequested(terminatedBy: HarnessStats["terminatedBy"]): boolean {
  return terminatedBy === "turn_cap_draft"
}

/** reflect agentic 单树落盘输入 */
export interface ReflectAgenticLandingInput {
  /** agent-loop 的 outcome（`turns` 进 transcript；`stats.terminatedBy` 是落盘形态的唯一判据） */
  outcome: { stats: HarnessStats; turns: readonly unknown[] }
  /** 定稿的修订树（**兜底之后**的 `finalResult.revised`，即最终工作树）；无产物路径缺省 */
  revised?: GamePlanV1
  /** 放行留痕（L1-4 强度闸的 inconclusive verdict）：给 ⇒ 产物写 `sampling.adoptionNote` */
  adoptionNote?: string
  /** reflect 的额外 sidecar（replay-report 等；harness / transcript 由本函数写） */
  writeExtraSidecars?: () => Promise<void>
  /** 成功路径的额外产物（`<out>.reflection.json` 等）；收尾最后一步，故 salvage 标注已生效 */
  afterWrite?: (plan: GamePlanV1) => Promise<void>
}

/**
 * reflect agentic 单树落盘闸（`--turns>1` 且非 portfolio 模式）：
 * 产物 = 最终工作树（`failed` ⇒ 无产物）+ `<out>.harness.json` / `<out>.transcript.jsonl`
 * + 可选 `<out>.replay-report.json`；失败路径清理 `<out>` 处遗留的旧产物（`failed` 语义
 * 优先于产物可用性，与 author 同口径）。
 */
export async function landReflectAgenticPlan(out: string, input: ReflectAgenticLandingInput): Promise<AgenticLanding> {
  const terminatedBy = input.outcome.stats.terminatedBy
  // failed ⇒ 即便调用方递了树也不落盘（失败语义优先）；salvage 判据见 salvageLandingRequested
  const plan = terminatedBy === "failed" ? undefined : input.revised
  const r = await landPlanArtifacts({
    products: [{ path: out, ...(plan !== undefined ? { plan } : {}) }],
    salvage: salvageLandingRequested(terminatedBy),
    ...(input.adoptionNote !== undefined ? { adoptionNote: input.adoptionNote } : {}),
    onLanded: (x) => {
      input.outcome.stats.planWritten = x.planWritten
      input.outcome.stats.salvage = x.salvage
      input.outcome.stats.artifactQuality = x.quality
      input.outcome.stats.admissible = x.admissible
      input.outcome.stats.diagnosticOnly = x.diagnosticOnly
    },
    writeSidecars: async () => {
      await writeHarnessSidecars(out, input.outcome)
      if (input.writeExtraSidecars !== undefined) await input.writeExtraSidecars()
    },
    ...(input.afterWrite !== undefined ? { afterWrite: (w) => input.afterWrite!(w[0].plan) } : {}),
  })
  return toAgenticLanding(r)
}

/**
 * 失败路径的统一出口（author one-shot / candidates、reflect one-shot 两形态共用）：
 * 不落盘 + 按产物清单清掉遗留 + 中文明确行 + exit 1。**不**触碰 sidecar
 * （调用方各自保留自己的诊断证据：agentic 走 landAgenticPlan / landReflectAgenticPlan，
 * one-shot 的证据在 stdout 与 `.prompt.txt` / `.reasoning.txt` / `.alternates.json` 等旁档）。
 */
export async function failWithoutArtifacts(opts: {
  /** 本次 run 本会写出的产物路径（失败即一个都不写；`isInput` 的跳过清理） */
  products: readonly LandingProduct[]
  /** 失败原因（中文行前缀） */
  reason: string
  /** 追加诊断行（如「sidecar 作为诊断证据保留」） */
  notes?: readonly string[]
}): Promise<PlanLandingResult> {
  const landing = await landPlanArtifacts({ products: opts.products, salvage: false })
  const paths = opts.products.map((p) => p.path)
  const shown = paths.length === 1 ? paths[0] : `${paths.length} 个产物（${paths.join(", ")}）`
  console.error(`${opts.reason}：未落盘 ${shown}（失败即不落盘，避免「失败记录 + 可用产物」在同一路径混读）`)
  for (const p of landing.removedPaths) {
    console.error(`  已删除该路径上遗留的 plan 产物（非本次产出，勿采信）：${p}`)
  }
  for (const e of landing.removeErrors) {
    console.error(`  ⚠️ 清理遗留产物失败（${e.path}：${e.message}）：该路径上可能存在非本次产物，勿采信`)
  }
  for (const p of landing.keptInputPaths) {
    console.error(`  ⚠️ ${p} 同时是本 run 的输入（manifest 引用），按输入保留未清理：该文件存在不代表本次成功`)
  }
  for (const n of opts.notes ?? []) console.error(`  ${n}`)
  process.exitCode = 1
  return landing
}

/** author 失败路径出口（one-shot / candidates / 校验用尽的统一入口；单产物形态） */
export async function failAuthorWithoutArtifact(out: string, reason: string): Promise<void> {
  await failWithoutArtifacts({ products: [{ path: out }], reason })
}
