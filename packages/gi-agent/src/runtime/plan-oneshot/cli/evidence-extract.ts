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
 * 局面级证据提取：从 run 目录的 trace + eval 产物中抽出
 * ① 高 blunder 决策点（oracle 认为明显更优，附局面 digest 与推荐动作）
 * ② fallback 局面（无规则命中、兜底执行 declareEnd 的决策点）
 * 供反思 prompt 做局面级诊断（而非只看聚合统计）。
 *
 * evidence = "engine-only"（2026-08-30 无 oracle 自进化臂）：一切 eval 读取
 * 短路——blunder 段消失、全量摘要行降级为引擎侧列（digest + 命中规则 +
 * 计划选择 + threat 读数 + thenMiss/fallback 标记），另产出斩杀威胁点
 * （opp.threat.lethal=true，无 oracle 时防御归因的唯一定量抓手）。
 *
 * evidence = "oracle-lite"（2026-10-09，L1-4 解决方案 3「自进化臂恢复 oracle 读数」）：
 * **只读聚合读数，逐点明细一律不读**。本文件是本口径的唯一定义点：
 *
 * ① **泄漏面 = 逐点 eval 明细**（`plan_eval<.suffix>[.side1].json`，含 `points[]`：
 *    seq / oracleBest / visitGap / isBlunder / alignmentMiss）。oracle-lite 的代码路径
 *    **物理不打开**这类文件——逐点面（blunder 段、逐点行渲染）一律走 engine-only 的
 *    降级形态（`extractDecisionEvidence` / `extractFullDigest` 对 oracle-lite 与
 *    engine-only 的输出逐字节相同）。
 * ② **可读面 = 两类聚合产物**：
 *    - `plan_eval_summary<.suffix>[.side1].json`（`plan:eval` 的 run 级汇总：blunder 率 /
 *      perRule 归因 / alignmentMiss 数；**不携带 visitGap 分布**）；
 *    - `plan_eval_summary.oracle-lite[.side1].json`（离线聚合旁档，`OracleLiteAggregateV1`，
 *      含 visitGap 分位；由 `cli/run-oracle-lite-aggregate.ts` 读逐点明细压成、写在新目录）。
 *    两者都只进 `# Oracle aggregate readout` 段（`extractOracleLiteReadout` +
 *    `formatOracleLiteAggregateSection`），不含任何逐点行。
 *    ②b（2026-10-09 收尾批）：**portfolio 层化形态**——`--portfolio` 臂的证据按组（逐层）
 *    组织（每个 run 目录 = 一个对手组；组内实际执舵层 = general + 本组路由命中的 single），
 *    故聚合段按**逐组分节 + 逐层归组**装配：每组的 `perRule` 归因图按 rule-key 的
 *    `general:` / `single:<label>:` 前缀重新分层渲染（形制对齐 `# Intent mesh` 的逐层分节，
 *    行前缀 `layer <层键>`）。**不新增任何数字**——标量仍是 run 级（一个 run 目录一份聚合
 *    产物），分节只是同一张 perRule 图的换轴呈现；无层前缀的键（intent 局部规则 / legacy）
 *    单列一层 `n/a`。单树臂不传 `portfolio` ⇒ 渲染**逐字节不变**。
 * ③ **断言分支**（`checkEvidenceHygiene`，三模式唯一判据）：
 *    - `engine-only`：任何 `plan_eval*` ⇒ leak（fail-fast，判据与文案逐字节沿用旧口径）；
 *    - `oracle-lite`：聚合产物放行；逐点明细**存在但一律不读**，只在启动时列一行审计
 *      （不 fail-fast 的理由：`plan:eval` 必然把逐点明细写进各局子目录 (`game-<n>`)，若把
 *      「存在」当泄漏，oracle-lite 在任何真实证据目录上都无法启动——保证改为
 *      **代码路径不可达**，由 `oracle-lite.test.ts` 的注入读取器机检，强于文件存在性代理）；
 *    - `oracle`：不做任何断言（既有行为逐字节不变）。
 */

import { readFile, readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { CHARACTER_TAG_DISABLE_SKILL } from "@gi-tcg/typings"
import { auraNameOf, ELEMENT_NAMES } from "../fields.js"
import { backfillTraceSignatures } from "../sig-backfill.js"
import { formatRuleKey, parseRuleKey } from "../rule-key.js"
import { perspectiveSideOf } from "../perspective.js"
import { isEngineDelegatedPick } from "../trace.js"
import type { PlanTraceFile, PlanTraceEntry, InfoFlowItem } from "../trace.js"
import type { MulliganEvidenceView } from "../decision-evidence.js"
import {
  isOracleLiteAggregateV1,
  oracleLiteAggregateFromSummary,
  oracleLiteFileNames,
  type OracleLiteAggregateV1,
} from "./oracle-lite-aggregate.js"

/** 规则键重建（拼键统一走 rule-key.ts；组合模式条目带层前缀，旧格式逐字节不变） */
function ruleKeyOf(e: PlanTraceEntry): string | null {
  if (!e.matchedRule) return null
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
  })
}

/**
 * 逐点面证据口径（**两值，既有契约**）：`modules.ts` / `plan-replay.ts` / `plan-prompts.ts`
 * 都按这两值分流（oracle = 读逐点 eval；engine-only = 一切 eval 读取短路）。
 */
export type EvidenceMode = "oracle" | "engine-only"

/**
 * reflect 的三模式证据口径（L1-4 解决方案 3，2026-10-09）：
 * - `oracle`（默认，既有行为）：读逐点 eval 回算（blunder 段 + 逐点 oracle 对照列）；
 * - `oracle-lite`：只读聚合读数（`plan_eval_summary*` / 离线聚合旁档），逐点明细一律不读
 *   （口径见文件头注）；
 * - `engine-only`：一切 eval 读取短路（含聚合产物，fail-fast 断言）。
 *
 * 三值只活在 reflect 线（`run-plan-reflect.ts` + 本文件）；下游只认两值的组件
 * （modules / plan-replay / plan-prompts）经 `downstreamPointwiseMode` /
 * `promptVariantMode` 显式翻译 ⇒ 那些文件零改动、零泄漏面。
 */
export type ReflectEvidenceMode = EvidenceMode | "oracle-lite"

/**
 * 逐点 eval 读取门控（**单一来源**）：只有 `oracle` 臂读逐点明细；
 * `oracle-lite` / `engine-only` 一律不读（逐点面渲染因此逐字节相同）。
 * 缺省（undefined）= oracle。
 */
export function readsPointwiseEval(mode: ReflectEvidenceMode | undefined): boolean {
  return (mode ?? "oracle") === "oracle"
}

/**
 * 下游**逐点读取**口径（modules / plan-replay 只认两值）：
 * `oracle-lite` 的逐点面 == `engine-only`（同一条"不读逐点"路径）⇒ 调用侧用本函数
 * 翻译，子组件零改动（也就零泄漏面）。
 */
export function downstreamPointwiseMode(mode: ReflectEvidenceMode): EvidenceMode {
  return mode === "oracle" ? "oracle" : "engine-only"
}

/**
 * 系统提示词家族口径（plan-prompts 只认两值）：`oracle-lite` 复用 **oracle 家族**的
 * 系统提示词——oracle-free 变体的「本轮完全没有外部强评数据」口径与本臂不符（本臂注入
 * 聚合读数），而 oracle 变体对逐点段的引用全是条件句式（"If the input contains …"），
 * 逐点段缺席不产生矛盾。⇒ 不新增 `prompts/*.md`、既有 14 条 sha 基线零变化。
 */
export function promptVariantMode(mode: ReflectEvidenceMode): EvidenceMode {
  return mode === "engine-only" ? "engine-only" : "oracle"
}

/** oracle 回算产物命名（顶层与 game-* 子目录；`plan_eval_summary*` 亦含在内） */
function isEvalArtifactName(name: string): boolean {
  return name.startsWith("plan_eval") && name.endsWith(".json")
}

/** 聚合产物命名（唯一可读面）：`plan_eval_summary*` */
function isAggregateArtifactName(name: string): boolean {
  return name.startsWith("plan_eval_summary") && name.endsWith(".json")
}

/** 逐点明细命名（唯一泄漏面）：`plan_eval*` 中排除 `plan_eval_summary*` */
function isPointwiseArtifactName(name: string): boolean {
  return isEvalArtifactName(name) && !isAggregateArtifactName(name)
}

/** run 目录（含 game-* 子目录）遍历：按 `name` 取文件名清单（统一 walker，口径单一来源） */
async function findArtifacts(runDir: string, match: (name: string) => boolean): Promise<string[]> {
  const hits: string[] = []
  let entries
  try {
    entries = await readdir(runDir, { withFileTypes: true })
  } catch {
    return hits
  }
  for (const e of entries) {
    if (e.isFile() && match(e.name)) hits.push(join(runDir, e.name))
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith("game-")) continue
    try {
      for (const f of await readdir(join(runDir, e.name))) {
        if (match(f)) hits.push(join(runDir, e.name, f))
      }
    } catch { /* 子目录不可读跳过 */ }
  }
  return hits.sort()
}

/**
 * 泄漏通道断言：列出 run 目录（含 game-* 子目录）内全部 oracle 回算产物
 * （plan_eval*.json / plan_eval_summary*.json）。engine-only 臂启动时调用，
 * 返回非空即 fail-fast——不允许依赖"文件恰好不存在"的隐式卫生。
 */
export async function findOracleArtifacts(runDir: string): Promise<string[]> {
  return findArtifacts(runDir, isEvalArtifactName)
}

/**
 * oracle-lite 的逐点明细清单（审计用：这类文件**存在但一律不读**，见文件头注 ③）。
 * 口径 = `plan_eval*` 排除 `plan_eval_summary*`（聚合产物不在内）。
 */
export async function findPointwiseEvalArtifacts(runDir: string): Promise<string[]> {
  return findArtifacts(runDir, isPointwiseArtifactName)
}

/**
 * 泄漏断言的**唯一判据**（三模式分支；测试与 CLI 同源，避免两处口径漂移）：
 * - `engine-only`：任何 `plan_eval*` ⇒ `{ kind: "leak" }`（fail-fast）；
 * - `oracle-lite`：聚合产物放行 ⇒ `{ kind: "aggregate-ok" }`，逐点明细只列审计清单
 *   （不阻断——代码路径不可达才是保证，见文件头注 ③）；
 * - `oracle`：`{ kind: "ok" }`（不做任何断言）。
 */
export type EvidenceHygieneVerdict =
  | { kind: "ok" }
  | { kind: "leak"; artifacts: string[] }
  | { kind: "aggregate-ok"; aggregateArtifacts: string[]; detailArtifacts: string[] }

export async function checkEvidenceHygiene(runDir: string, mode: ReflectEvidenceMode): Promise<EvidenceHygieneVerdict> {
  if (mode === "engine-only") {
    const artifacts = await findOracleArtifacts(runDir)
    return artifacts.length > 0 ? { kind: "leak", artifacts } : { kind: "ok" }
  }
  if (mode === "oracle-lite") {
    const [aggregateArtifacts, detailArtifacts] = await Promise.all([
      findArtifacts(runDir, isAggregateArtifactName),
      findPointwiseEvalArtifacts(runDir),
    ])
    return { kind: "aggregate-ok", aggregateArtifacts, detailArtifacts }
  }
  return { kind: "ok" }
}

/** 聚合读数段的组输入（`label` = 多组模式的组名前缀；单组不设） */
export interface OracleLiteReadout {
  label: string
  /** 本组聚合读数（null = 无聚合产物 ⇒ 渲染降级一行；**逐点明细不作回退源**） */
  aggregate: OracleLiteAggregateV1 | null
  /** 读到聚合产物的文件名（aggregate !== null 时存在；审计用） */
  sourceFile?: string
  /** 本组逐点明细文件数（审计；本臂不读其内容） */
  detailCount: number
  /**
   * 存在但**未采用**的离线聚合旁档（审计）：其口径（`evalSuffix`）与本次请求不一致时
   * 不得混用（跨口径比较无意义）⇒ 记录原因并渲染成一行显式说明，避免"静默无读数"。
   */
  sidecarSkipped?: { file: string; evalSuffix: string | null; requested: string | null }
}

export interface OracleLiteReadOptions {
  /** oracle 回算产物后缀（如 "nn"）；缺省读 ISMCTS 口径 */
  evalSuffix?: string
  label?: string
  /**
   * 注入读取器（**测试用**：记录被打开的路径、可拦截逐点明细路径）。
   * 缺省 = node:fs 读 JSON（解析失败返回 null，永不抛）。
   */
  readJson?: (path: string) => Promise<unknown | null>
}

/**
 * oracle-lite 聚合读数提取（**只打开聚合产物**）：优先离线聚合旁档
 * （`plan_eval_summary.oracle-lite[.side1].json`，含 visitGap 分位；仅当其后缀与请求一致），
 * 否则回落 `plan_eval_summary<.suffix>[.side1].json`；两者皆缺 / 畸形 ⇒ `aggregate: null`
 * （调用侧渲染降级一行，不阻断）。逐点明细只数个数、绝不打开（口径见文件头注）。
 */
export async function extractOracleLiteReadout(
  runDir: string,
  side: 0 | 1,
  opts?: OracleLiteReadOptions,
): Promise<OracleLiteReadout> {
  const label = opts?.label ?? basename(runDir)
  const read = opts?.readJson ?? (async (p: string): Promise<unknown | null> => {
    try {
      return JSON.parse(await readFile(p, "utf-8")) as unknown
    } catch {
      return null
    }
  })
  const detailCount = (await findPointwiseEvalArtifacts(runDir)).length
  const names = oracleLiteFileNames(side, opts?.evalSuffix)
  const requested = opts?.evalSuffix ?? null
  // ① 离线聚合旁档（唯一携带 visitGap 分布的可读产物）。口径不一致 ⇒ 不采用、只记审计
  //    （跨口径混用会让"blunderRate 对比"变成两个 oracle 之间的比较 = 无意义）。
  const sidecarRaw = await read(join(runDir, names.sidecar))
  if (isOracleLiteAggregateV1(sidecarRaw)) {
    if (sidecarRaw.evalSuffix === requested) {
      return { label, aggregate: sidecarRaw, sourceFile: names.sidecar, detailCount }
    }
    // 旁档在但口径不符：落到 ② 并在段内明说（不静默）
    const summaryRaw = await read(join(runDir, names.summary))
    const aggregate = oracleLiteAggregateFromSummary(summaryRaw, { side, evalSuffix: requested })
    return {
      label,
      aggregate,
      ...(aggregate !== null ? { sourceFile: names.summary } : {}),
      detailCount,
      sidecarSkipped: { file: names.sidecar, evalSuffix: sidecarRaw.evalSuffix, requested },
    }
  }
  // ② plan:eval 的 run 级汇总（无 visitGap 分布）
  const summaryRaw = await read(join(runDir, names.summary))
  const aggregate = oracleLiteAggregateFromSummary(summaryRaw, { side, evalSuffix: requested })
  return { label, aggregate, ...(aggregate !== null ? { sourceFile: names.summary } : {}), detailCount }
}

/** 口径不一致的离线聚合旁档 → 一行英文审计说明（单一来源；两分支共用） */
function sidecarSkippedNote(skipped: { file: string; evalSuffix: string | null; requested: string | null }): string {
  const label = (v: string | null) => (v === null ? "ISMCTS" : v)
  return `- note: the offline aggregate sidecar ${skipped.file} records evalSuffix=${label(skipped.evalSuffix)} but this run requested evalSuffix=${label(skipped.requested)} — NOT used (mixing two oracle families makes the numbers incomparable); pass the matching --eval-suffix to use it.`
}

/** 百分比渲染（一位小数；与既有 oracle re-evaluation 行同口径） */
function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

// ── ②b：聚合段的 portfolio 层化形态（逐组分节 + 逐层归组）─────────────────

/**
 * 无层前缀的键所属的桶（渲染为 `layer n/a`）：intent 局部规则（`intent:<id>:…`，层归属由
 * 计划承载、键面不带 general:/single: 前缀）与 legacy 单树键（`global:<p>` 等）。
 * 单列一桶而不是硬塞进 general 层——那会把"层不明"读成"general 层的问题"。
 */
const ORACLE_LITE_LAYER_NA = "n/a"

/** 聚合段的 portfolio 装配输入（②b）：**逐组参与的层** + 逐组路由生效层（诊断标注） */
export interface OracleLitePortfolioContext {
  /**
   * 组 label → 本 run **实际参与**的层（canonical 序：`general` 在前，其后是本 run 路由
   * 命中的 `single:<label>`）。缺省/未列的组回落"按 perRule 键现推出层"（见 `layerOrderOf`）。
   */
  layersByLabel: ReadonlyMap<string, readonly string[]>
  /** 组 label → 本 run 路由生效层（`general` / `single:<label>`；进层行括号标注，缺省不标注） */
  routedLayerByLabel?: ReadonlyMap<string, string>
}

/** 聚合段渲染选项（缺省 = 单树形态，**逐字节不变**） */
export interface OracleLiteSectionOptions {
  /** portfolio 层化形态；给了才追加逐层 blame 行（口径见文件头 ②b） */
  portfolio?: OracleLitePortfolioContext
}

/** perRule 键 → 层键（`general` / `single:<label>` / `n/a`）；只走 rule-key.ts 的解析器 */
export function oracleLiteLayerOfKey(key: string): string {
  const parsed = parseRuleKey(key)
  if (parsed?.layer === undefined) return ORACLE_LITE_LAYER_NA
  return parsed.layer.kind === "general" ? "general" : parsed.layer.kind === "single" ? `single:${parsed.layer.label}` : ORACLE_LITE_LAYER_NA
}

/** perRule 图按层键分组（层键 → 该层的 [键, 读数] 列表，保序） */
function oracleLiteLayerBuckets(perRule: OracleLiteAggregateV1["perRule"]): Map<string, Array<[string, { points: number; blunders: number }]>> {
  const buckets = new Map<string, Array<[string, { points: number; blunders: number }]>>()
  for (const [key, value] of Object.entries(perRule)) {
    const layer = oracleLiteLayerOfKey(key)
    const list = buckets.get(layer)
    if (list === undefined) buckets.set(layer, [[key, value]])
    else list.push([key, value])
  }
  return buckets
}

/**
 * 层序：**声明序优先**（该 run 实际参与的层，canonical = general → 该组 single），
 * 其后是 perRule 里现推出但未声明的层（字典序，保证确定性），`n/a` 恒置末。
 */
function oracleLiteLayerOrder(declared: readonly string[], buckets: ReadonlyMap<string, unknown>): string[] {
  const order: string[] = []
  for (const layer of declared) {
    if (!order.includes(layer) && layer !== ORACLE_LITE_LAYER_NA) order.push(layer)
  }
  for (const layer of [...buckets.keys()].sort()) {
    if (layer !== ORACLE_LITE_LAYER_NA && !order.includes(layer)) order.push(layer)
  }
  if (buckets.has(ORACLE_LITE_LAYER_NA)) order.push(ORACLE_LITE_LAYER_NA)
  return order
}

/**
 * 某组的逐层 blame 行（**纯函数**；每行 = `layer <层键>[: …]`，形制对齐 `# Intent mesh` 的
 * 逐层分节）：层的 `perRule` 归因按 blunders 降序取 top 10（与顶层 flat 行同口径，**不新增
 * 数字**）；该层无键 ⇒ 一行显式"无归因"（不静默省略——`general:` / `single:` 前缀缺席本身
 * 是信息：该层在这些对局里没匹配上，或聚合产物早于层前缀口径）。
 */
export function formatOracleLiteLayerLines(readout: OracleLiteReadout, portfolio: OracleLitePortfolioContext): string[] {
  const aggregate = readout.aggregate
  if (aggregate === null) return []
  const buckets = oracleLiteLayerBuckets(aggregate.perRule)
  const declared = portfolio.layersByLabel.get(readout.label) ?? []
  const routed = portfolio.routedLayerByLabel?.get(readout.label)
  const lines = [
    "- layered blame (portfolio: the same perRule map re-grouped by the rule key's `general:` / `single:<label>:` layer prefix — no new numbers; the scalars above remain run-level because one run dir carries one aggregate artifact):",
  ]
  for (const layer of oracleLiteLayerOrder(declared, buckets)) {
    const head = `layer ${layer}${layer === routed ? " (routed in this run)" : ""}`
    const entries = buckets.get(layer) ?? []
    if (entries.length === 0) {
      lines.push(`- ${head}: no rule key attributed to this layer in the aggregate (the layer never matched in these games, or the artifact predates layer-prefixed keys)`)
      continue
    }
    const top = Object.fromEntries([...entries].sort((x, y) => y[1].blunders - x[1].blunders || y[1].points - x[1].points).slice(0, 10))
    const more = entries.length > 10 ? ` (+${entries.length - 10} more keys)` : ""
    lines.push(`- ${head}: ${entries.length} rule key(s), top ${Math.min(10, entries.length)} by blunders: ${JSON.stringify(top)}${more}`)
  }
  return lines
}

/** 无聚合产物的组在 portfolio 形态下的层清单行（让"哪些层没有 oracle 读数"显式可见） */
function oracleLiteNoAggregatePortfolioLine(readout: OracleLiteReadout, portfolio: OracleLitePortfolioContext): string | null {
  const layers = portfolio.layersByLabel.get(readout.label)
  if (layers === undefined || layers.length === 0) return null
  return `- portfolio layers in this run (no aggregate readout for any of them): ${layers.join(", ")}`
}

/**
 * 聚合读数段渲染（`# Oracle aggregate readout`）——oracle-lite 臂首轮 user 消息的
 * oracle 侧**唯一**通道。纯函数、无 IO；任何一组无聚合产物都只写一行降级说明（不阻断）。
 * 段内明写"这是聚合层读数、逐点不可见"，避免模型据聚合数字臆造逐点断言。
 *
 * `options.portfolio` 缺省 ⇒ **单树形态，逐字节不变**（既有调用方与旧臂不受影响）；
 * 给了 ⇒ portfolio 层化形态（②b）：每组在既有块之后追加逐层 blame 行，无聚合产物的组
 * 额外列一行"本 run 参与的层"（口径见文件头 ②b）。
 */
export function formatOracleLiteAggregateSection(
  readouts: readonly OracleLiteReadout[],
  options?: OracleLiteSectionOptions,
): string {
  const portfolio = options?.portfolio
  const multi = readouts.length > 1
  const lines: string[] = [
    "# Oracle aggregate readout (oracle-lite arm; aggregates only)",
    "",
    "This arm reads **only aggregate** oracle artifacts — the run-level re-evaluation summary and, when present, an offline aggregate sidecar built from it. Per-point `plan_eval*` detail (which decision point was wrong, what the oracle preferred there) is **never opened** in this arm; that is the leakage boundary. So read these as an aggregate-level signal: how large the oracle disagreement is, and which rules carry the blame. `blunderRate` = oracle-disagreement points / comparable points (alignment-miss points are excluded from the denominator); the visitGap distribution is available only from the offline aggregate sidecar. Do **not** turn an aggregate number into a per-point claim.",
  ]
  if (portfolio !== undefined) {
    lines.push(
      "",
      "Portfolio mode: these evidence run dirs are two-layer (`general` + one `single` per routed opponent), so each group's perRule blame is additionally re-grouped by the layer prefix of the rule key right below its flat line. The flat line and the layered lines are the **same numbers**; the group header is the run dir (one opponent group), the layer lines are the layers actually executed in that run.",
    )
  }
  for (const r of readouts) {
    const hdr = multi ? `## Opponent group ${r.label}` : "## Aggregate stats"
    const a = r.aggregate
    if (a === null) {
      lines.push("", hdr,
        "- no aggregate oracle artifact found in this run dir (looked for `plan_eval_summary<.suffix>[.side1].json` and the offline sidecar `plan_eval_summary.oracle-lite[.side1].json`; per-point detail is deliberately NOT used as a fallback) — no oracle-side readout for this group (engine-side evidence only).")
      if (portfolio !== undefined) {
        const layerLine = oracleLiteNoAggregatePortfolioLine(r, portfolio)
        if (layerLine !== null) lines.push(layerLine)
      }
      if (r.sidecarSkipped !== undefined) lines.push(sidecarSkippedNote(r.sidecarSkipped))
      if (r.detailCount > 0) {
        lines.push(`- note: ${r.detailCount} per-point eval detail file(s) exist in this run dir but are NOT read by this arm (audit only).`)
      }
      continue
    }
    const suffixNote = a.evalSuffix === null ? "ISMCTS oracle" : `${a.evalSuffix} oracle`
    const sourceNote = a.source === "offline-aggregate"
      ? "offline aggregate over per-point detail (aggregate only — no per-point row crosses this boundary)"
      : "run-level re-evaluation summary (this artifact does NOT carry the visitGap distribution — per-point detail deliberately unread)"
    const perRuleEntries = Object.entries(a.perRule).sort((x, y) => y[1].blunders - x[1].blunders || y[1].points - x[1].points)
    const top = Object.fromEntries(perRuleEntries.slice(0, 10))
    const more = perRuleEntries.length > 10 ? ` (+${perRuleEntries.length - 10} more rules)` : ""
    const visitGap = a.visitGap === null
      ? "visitGap: n/a (not carried by this aggregate artifact; per-point detail unread)"
      : `visitGap: p50=${a.visitGap.p50.toFixed(3)} p90=${a.visitGap.p90.toFixed(3)} max=${a.visitGap.max.toFixed(3)} mean=${a.visitGap.mean.toFixed(3)} (n=${a.visitGap.n})`
    lines.push("", hdr,
      `- source: ${r.sourceFile ?? "?"} (${sourceNote})`,
      `- oracle: ${suffixNote}, config=${a.config === null ? "n/a" : JSON.stringify(a.config)}`,
      `- games=${a.games}, points=${a.totalPoints} (comparable=${a.comparablePoints}), blunders=${a.totalBlunders} (blunderRate=${pct(a.blunderRate)}), divergences=${a.totalDivergences}, alignment-miss=${a.totalAlignmentMisses} (${pct(a.alignmentMissRate)} of points)`,
      `- perRule blame (top ${Math.min(10, perRuleEntries.length)} of ${perRuleEntries.length} by blunders; points/blunders per rule key): ${JSON.stringify(top)}${more}`,
      `- ${visitGap}`)
    // ②b：portfolio 形态追加逐层归组行（**同一张 perRule 图**的换轴呈现，零新数字）
    if (portfolio !== undefined) lines.push(...formatOracleLiteLayerLines(r, portfolio))
    if (r.sidecarSkipped !== undefined) lines.push(sidecarSkippedNote(r.sidecarSkipped))
    if (r.detailCount > 0) {
      lines.push(`- note: ${r.detailCount} per-point eval detail file(s) exist in this run dir but are NOT read by this arm (audit only).`)
    }
  }
  return lines.join("\n")
}


interface EvalPoint {
  seq: number
  round: number
  visitGap: number | null
  isBlunder: boolean
  isDivergence?: boolean
  alignmentMiss?: boolean
  oracleBest: string
  chosen: PlanTraceEntry["chosen"]
  matchedRule: string | null
}

interface EvalFile {
  points?: EvalPoint[]
}

interface EvidenceOptions {
  maxBlunders?: number
  maxFallbacks?: number
  maxPerGame?: number
  /** engine-only / oracle-lite 斩杀威胁点（opp.threat.lethal=true）行数上限（默认 8） */
  maxThreats?: number
  /** oracle 回算产物后缀（如 "nn" → plan_eval.nn.json）；缺省读 ISMCTS 口径 */
  evalSuffix?: string
  /**
   * 证据口径（默认 oracle）：`oracle-lite` / `engine-only` 都不读逐点 eval，
   * 只产引擎侧证据（oracle-lite 的 oracle 侧通道 = 聚合段，见 `extractOracleLiteReadout`）。
   */
  evidence?: ReflectEvidenceMode
  /** 交叉对手合并时的组名：行首 game 名前加 "label/" 前缀（单目录不设） */
  label?: string
}

/**
 * board 实体 lite（summon / support / combatStatus）与角色附着实体共用，字段口径
 * = core/src/io.ts 的 exposeEntity（520-539）：
 * - variableName / variableValue：该实体**最后一个 visible 变量**（蒂玛乌斯
 *   `material=2`、立本 `usage=3`、召唤物 usage）；
 * - shield：shield 变量值（io.ts:532；只有 `.shield()` 一类实体暴露）；
 * - hasUsagePerRound：任一 usagePerRound* 变量非零（io.ts:492-494）= 本回合还有可用次数。
 * 三者皆缺 = 旧产物形态 → 渲染逐字节退回纯名字（见 entityLabel）。
 */
interface PbEntityLite {
  definitionId?: number
  variableName?: string
  variableValue?: number
  shield?: number
  hasUsagePerRound?: boolean
}

interface PbCharLite {
  id: number
  definitionId: number
  health: number
  maxHealth: number
  energy: number
  maxEnergy: number
  aura: number
  defeated: boolean
  /** 附着实体：装备 / 状态 / 护盾（io.ts:598；旧产物无此键） */
  entity?: PbEntityLite[]
  /**
   * bitor of CharacterTag（typings common_enums.ts:97-101；旧产物无此键）。
   * 注意位值：SHIELD=1<<0、BARRIER=1<<1、**DISABLE_SKILL=1<<2=4**、
   * NIGHTSOULS_BLESSING=1<<3、BOND_OF_LIFE=1<<4（勿抄成 1<<3）。
   */
  tags?: number
}

/** 玩家视角 lite：只取 digest 渲染用到的列 */
type PbPlayerLite = PbStateLite["player"][number]

interface PbStateLite {
  roundNumber: number
  currentTurn: number
  player: Array<{
    activeCharacterId?: number
    character: PbCharLite[]
    dice: number[]
    /** attachment：仅己方非隐藏时暴露（对手 hide=true 时附着整体为空，io.ts:536-537） */
    handCard: { definitionId: number; attachment?: { definitionId: number }[] }[]
    summon: PbEntityLite[]
    support: PbEntityLite[]
    combatStatus: PbEntityLite[]
    /** 牌库（io.ts:632：双方都暴露，对手 hide=true 时内容脱敏、**长度仍是真实余量**）；旧产物无此键 */
    pileCard?: unknown[]
    initiativeSkill: unknown[]
    declaredEnd?: boolean
    legendUsed?: boolean
  }>
}

function nameOf(defId: number | undefined): string {
  if (defId === undefined) return "?"
  return DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)
}

function charLite(p: PbStateLite["player"][number]): PbCharLite | undefined {
  return p.character.find((c) => c.id === p.activeCharacterId)
}

/** 骰子色面统计：只聚合元素色与万能，点数信息是决策可行动性的核心（技能费按元素色计） */
function diceColorSummary(dice: number[] | undefined): string {
  if (!dice || dice.length === 0) return "0"
  const counts = new Map<string, number>()
  let omni = 0
  for (const d of dice) {
    if (d === 8) { omni++; continue }
    const el = ELEMENT_NAMES[d - 1]
    if (el) counts.set(el, (counts.get(el) ?? 0) + 1)
  }
  const colors = ELEMENT_NAMES.filter((el) => counts.has(el))
    .map((el) => `${el}${counts.get(el)}`)
    .join("")
  return `${colors || "noElement"}${omni > 0 ? `+omni${omni}` : ""}/${dice.length}`
}

/**
 * 控制位标记：CHARACTER_TAG_DISABLE_SKILL 置位 = 该角色「无法使用技能」
 * （typings common_enums.ts:99 = 1<<2；数据侧如石化 116033、冻结类状态）。
 * 方括号标记沿用 digest 既有 [EFFECTLESS] 的形态（此处小写，与 aura= 一类状态读数同调）。
 */
const DISABLED_MARK = "[disabled]"

/** 角色行统一形态：`Name(defId) HP8/10 E2/3`；该位无角色 → "?" */
function fmtChar(c: PbCharLite | undefined): string {
  return c ? `${nameOf(c.definitionId)}(${c.definitionId}) HP${c.health}/${c.maxHealth} E${c.energy}/${c.maxEnergy}` : "?"
}

/** 角色自身附着实体的护盾合计（口径同 field-reference 的 `self.characters.<defId>.shield`：只算附着实体） */
function charShield(c: PbCharLite): number {
  let sum = 0
  for (const e of c.entity ?? []) sum += e.shield ?? 0
  return sum
}

/**
 * 角色附着摘要的**各段**（调用方决定分隔符：出战行用空格、后台行必须无分隔以保持列表可解析）：
 * - 护盾合计 `+s2`（角色自身附着实体；出战状态护盾不并入——那类在 `status[...]` 列单独渲染）
 * - 控制位 `[disabled]`
 * - 附着实体名字列表 `{A,B}`（`withNames` 时才出；上限 4 个，与 board 实体列表同口径）
 * 无 entity / tags 键（旧产物）或字段为空 → 返回空数组 → 角色行逐字节退化为旧形态。
 */
function charAttachParts(c: PbCharLite, withNames: boolean): string[] {
  const parts: string[] = []
  const shield = charShield(c)
  if (shield > 0) parts.push(`+s${shield}`)
  if (typeof c.tags === "number" && (c.tags & CHARACTER_TAG_DISABLE_SKILL) !== 0) parts.push(DISABLED_MARK)
  if (withNames) {
    const ents = c.entity ?? []
    if (ents.length > 0) {
      const names = ents.slice(0, 4).map((e) => nameOf(e.definitionId)).join(",")
      parts.push(`{${names}${ents.length > 4 ? `…${ents.length} total` : ""}}`)
    }
  }
  return parts
}

/**
 * 非出战存活角色 → `Xiangling(E0/3) Chongyun(E0/2)+s1[disabled]`
 * （阵亡由存活数表达，不重复列出；护盾/控制标记紧跟该角色且**无空格**——本段是
 * 空格分隔的紧凑列表，插入空格会破坏边界）。
 */
function benchChars(p: PbPlayerLite): string {
  return p.character
    .filter((c) => c.id !== p.activeCharacterId && !c.defeated)
    .map((c) => `${nameOf(c.definitionId)}(E${c.energy}/${c.maxEnergy})${charAttachParts(c, false).join("")}`)
    .join(" ")
}

/**
 * 出战角色段：`<label> <char> aura=<x> <附着摘要(含名字)> <bench>`
 * aura 对称渲染（双方出战位都印，旧版只印对手位）；附着摘要与 bench 无数据时
 * 逐字节退回旧形态（`aura=?` 沿用旧版缺位写法）。
 */
function activeSegment(label: string, p: PbPlayerLite | undefined, c: PbCharLite | undefined): string {
  const aura = `aura=${c ? auraNameOf(c.aura) : "?"}`
  const attach = c ? charAttachParts(c, true) : []
  const head = `${label} ${fmtChar(c)} ${aura}${attach.length > 0 ? ` ${attach.join(" ")}` : ""}`
  const bench = p ? benchChars(p) : ""
  return bench ? `${head} ${bench}` : head
}

/** 牌库余量（pileCard 长度；对手 hide=true 只脱敏内容）。旧产物缺键 → "?"，不崩 */
function pileCount(p: PbPlayerLite | undefined): number | string {
  return p?.pileCard?.length ?? "?"
}

/** shield 变量的变量名（core/src/builder/entity.ts:529 的 `.shield()` 走 variableCanAppend("shield")） */
const SHIELD_VAR_NAME = "shield"

/**
 * 实体可见读数 → `Name(var=value,s=2)*`（2026 P0-1 升级）。逐项：
 * - variableName 非空 → `(var=value)`（蒂玛乌斯 material=2 / 立本 usage=3 / 召唤物 usage）；值缺失 → `?`
 * - shield 变量 → `(s=2)`（护盾专用短名，与括号内 `var=value` 文风一致；角色行的合计写作 `+s2`）：
 *   variableName 本身就是 "shield" 时是同一读数，不重复渲染
 * - hasUsagePerRound（本回合还有可用次数）→ 名字后的 `*` 标记
 * - `withDefId`（**只由战斗状态置位**，2026-09-21 defId 渲染批）→ 名字后插 `#<defId>`：
 *   战斗状态是「同名不同变体」的重灾区——如重华叠霜领域由 11042 技能默认生成 `111041`
 *   （只转冰），有天赋 211041 时才生成 `111042`（+1）；只印名字则两变体在证据通道不可分辨，
 *   而 v2 实验的判据（111042 出现 0/16 局）正依赖该区分。召唤/支援/装备/附着不加（范围守门）。
 * 三项皆无（旧产物 / 无可见变量的普通实体）→ 逐字节退回旧形态的纯名字。
 */
function entityLabel(e: PbEntityLite, withDefId = false): string {
  const flags: string[] = []
  if (e.variableName === SHIELD_VAR_NAME) {
    const v = e.variableValue ?? e.shield
    if (v !== undefined) flags.push(`s=${v}`)
  } else {
    if (typeof e.variableName === "string" && e.variableName !== "") {
      flags.push(`${e.variableName}=${e.variableValue ?? "?"}`)
    }
    if (typeof e.shield === "number" && e.shield > 0) flags.push(`s=${e.shield}`)
  }
  const star = e.hasUsagePerRound === true ? "*" : ""
  const id = withDefId && e.definitionId !== undefined ? `#${e.definitionId}` : ""
  return `${nameOf(e.definitionId)}${id}${star}${flags.length > 0 ? `(${flags.join(",")})` : ""}`
}

/**
 * 召唤/支援/战斗状态实体 → `support[蒂玛乌斯(material=2),立本(usage=3)]`
 * （单类上限 4 个，超出省略计数；空返回空串）。
 * `withDefId` 只对战斗状态列表开启（见 entityLabel）：`status[重华叠霜领域#111041(duration=2)]`。
 */
function entityList(items: PbEntityLite[] | undefined, label: string, withDefId = false): string {
  if (!items || items.length === 0) return ""
  const names = items
    .slice(0, 4)
    .map((e) => entityLabel(e, withDefId))
    .join(",")
  return `${label}[${names}${items.length > 4 ? `…${items.length} total` : ""}]`
}

/**
 * 手牌附着 defId → 英文短名（a4，2026-09-19）。canonical 名称与语义见
 * packages/data/src/commons.ts:181-279（201 费用增加 / 202 费用降低 / 204 电击 /
 * 206 赋能 / 207 不可调和 / 208 无效化）；未知 defId 原样渲染数字。
 * 短名用英文，与 digest 其余列（round / hand / summon…）文风一致。
 */
const HAND_ATTACHMENT_SHORT_NAMES: Readonly<Record<number, string>> = {
  201: "cost+1",
  202: "cost-1",
  204: "electroshock",
  206: "empowered",
  207: "no-tuning",
  208: "effectless",
}

/**
 * 己方手牌附着读数 → `handMods[Name(defId):mod,mod Other(defId):mod]`
 * （同卡多附着逗号分隔、多张卡空格分隔）；无附着返回空串（parts 不追加，
 * 旧产物逐字节兼容）。只读 me：对手手牌附着在 hide=true 时整体隐藏，物理不可见。
 */
function handMods(p: PbStateLite["player"][number]): string {
  const entries: string[] = []
  for (const card of p.handCard) {
    if (!card.attachment || card.attachment.length === 0) continue
    const mods = card.attachment
      .map((a) => HAND_ATTACHMENT_SHORT_NAMES[a.definitionId] ?? String(a.definitionId))
      .join(",")
    entries.push(`${nameOf(card.definitionId)}(${card.definitionId}):${mods}`)
  }
  return entries.length > 0 ? `handMods[${entries.join(" ")}]` : ""
}

/**
 * 己方手牌构成段（2026-10-26 证据可读性批）：`hand 5[330001,322008,…]`（顺序 = 引擎手牌序，
 * defId 是规则/审计域）。空手牌 / 旧产物无 `handCard` 数组时退化为旧的 `hand 0` / `hand ?`，
 * 逐字节兼容。**只读 me**：对手手牌在 hide=true 时 definitionId 已被引擎置 0（物理不可见），
 * 本段不对对手输出任何构成（只保留下方 `opp hand N` 计数）。
 *
 * 为什么不是名字：digest 是 reflect prompt 的 token 敏感面，defId 已足以逐张对账（规则与
 * mulligan 声明都写 defId）；人类/模型需要名字时走 decision-evidence 的导出（那边带 nameOf）。
 */
function handSegment(me: PbStateLite["player"][number] | undefined): string {
  if (me === undefined || me.handCard === undefined) return "hand ?"
  if (me.handCard.length === 0) return "hand 0"
  return `hand ${me.handCard.length}[${me.handCard.map((c) => c.definitionId ?? 0).join(",")}]`
}

/**
 * mulligan **实际**换出/换入段（2026-10-26 证据可读性批；单一渲染函数 = fullDigest / modules /
 * organizer 共用）。口径见 `PlanTraceEntry.mulligan`：
 * - `out[名(defId),…]` = 实际从手牌换回牌堆的牌；`in[…]` = 实际换入手牌的牌；
 * - `matches requested` / `MISMATCH vs requested` = 与 `chosen.removedDefIds` 的逐副本比对；
 *   `requested=?` = 旧 keep_all 档（chosen 为 null），请求侧不可判；
 * - `(truncated)` = 旧产物回落路径的 infoFlow 被 `…+N` 溢出标记截断（读数可能不全）。
 *
 * 无证据（`null`：旧产物换牌事件未观测到）⇒ 返回空串，调用行逐字节退化为旧形态。
 */
export function formatMulliganActual(m: MulliganEvidenceView | null): string {
  if (m === null) return ""
  const out = m.removedFromHand.length > 0
    ? m.removedFromHand.map((defId) => `${nameOf(defId)}(${defId})`).join(",")
    : ""
  const into = m.drawnIntoHand.length > 0
    ? m.drawnIntoHand.map((defId) => `${nameOf(defId)}(${defId})`).join(",")
    : ""
  const verdict = m.matchesRequested === null
    ? "requested=?"
    : m.matchesRequested ? "matches requested" : "MISMATCH vs requested"
  return `mulligan actual: out[${out}] in[${into}] ${verdict}${m.complete ? "" : " (truncated)"}`
}

/**
 * 决策时刻玩家视角 state → 单行紧凑 digest。
 * 信息口径（2026-09 修订）：可行动性（骰色）、节奏（非出战角色充能）、
 * 公开信息（对手手牌数、双方牌库余量）、持续收益/状态（召唤/支援/战斗状态，
 * 带可见变量与护盾读数，非空才追加；**战斗状态另带 `#defId`**——同名不同变体
 * 如重华叠霜领域 111041/111042 必须可分辨，2026-09-21 defId 渲染批）、双方出战 aura（对称）、
 * 角色附着摘要（护盾合计 / 控制位 / 附着实体名，非空才追加）、己方手牌附着读数（handMods，
 * 非空才追加；对手物理不可见）。
 * 仍剪裁：双方手牌内容（我方数量、对手物理不可见）、牌堆内容（只印余量；对手
 * hide=true 内容物理不可见）、骰点以外的细节。
 */
export function compactStateDigest(sigJson: string, side: 0 | 1): string {
  try {
    const s = JSON.parse(sigJson) as PbStateLite
    const me = s.player[side]
    const opp = s.player[side === 0 ? 1 : 0]
    const myActive = me ? charLite(me) : undefined
    const oppActive = opp ? charLite(opp) : undefined
    const myAlive = me?.character.filter((c) => !c.defeated).length ?? "?"
    const oppAlive = opp?.character.filter((c) => !c.defeated).length ?? "?"
    const parts = [
      `round${s.roundNumber}`,
      activeSegment("our active", me, myActive),
      activeSegment("opp active", opp, oppActive),
      `dice[${diceColorSummary(me?.dice)}]`,
      handSegment(me),
      `opp hand ${opp?.handCard.length ?? "?"}`,
      `pile ${pileCount(me)}/${pileCount(opp)}`,
      `alive ${myAlive}v${oppAlive}`,
    ]
    if (me) {
      const extra = [
        entityList(me.summon, "summon"),
        entityList(me.support, "support"),
        entityList(me.combatStatus, "status", true),
        entityList(opp?.summon, "opp summon"),
        entityList(opp?.support, "opp support"),
        entityList(opp?.combatStatus, "opp status", true),
      ].filter(Boolean).join(" ")
      if (extra) parts.push(extra)
      const mods = handMods(me)
      if (mods) parts.push(mods)
    }
    return parts.join(" | ")
  } catch {
    return "(state parse failed)"
  }
}

/**
 * a3（2026-09-19）：chosen 的费用/无效化读数（costSum / effectless）由同批在
 * trace.ts 的 `PlanTraceEntry.chosen` 上以增量可选键加入（a1/a2）。本文件用局部
 * 加宽类型读取，不直接依赖该声明的精确形状（`effectless?: true` vs `boolean`），
 * 避免与 trace.ts 的编译顺序竞争。两键皆缺（旧产物 / 普通场景）时渲染逐字节不变。
 */
type ChosenCostLite = NonNullable<PlanTraceEntry["chosen"]> & {
  /** 本动作 requiredCost 计数求和（a1；语义同 plan-player-io 的 costOf） */
  costSum?: number
  /** 打出无效（手牌附着 208 / eventEffectless tag → willBeEffectless，a1） */
  effectless?: boolean
  /**
   * P1-4（2026-09-20）：switchHands 本次换出的牌面 defId（trace.ts 已声明为可选键；
   * 此处走同一局部加宽模式读取）。缺键 = 旧产物 ⇒ 渲染退化为裸 `switchHands`。
   */
  removedDefIds?: number[]
  /**
   * 2026-09-29：调和实际弃掉的牌 defId / 目标骰面短名（trace.ts 已声明为可选键；
   * 此处走同一局部加宽模式读取）。缺键 = 旧产物 ⇒ 渲染退化为裸 `elementalTuning`。
   */
  discardDefId?: number
  targetDiceType?: string
  /**
   * 2026-10-22「后台料理 / combatFood」探针批：playCard 候选的目标角色 defId 列表
   * （trace.ts 已声明为可选键；此处走同一局部加宽模式读取）。缺键 = 旧产物 /
   * 目标解析不出 ⇒ 渲染退化为不带 `→…` 段的旧行（逐字节兼容）。
   */
  targetDefIds?: number[]
}

/**
 * chosen 决策行文本（全 digest 面单一来源）。P1-4 起两个新分支：
 * - `selectCard`：`selectCard <name> (of N candidates)`——候选数经第二参数（trace 条目的
 *   `candidateCount`）传入；旧调用点不传 ⇒ 省略 `(of N candidates)`。
 * - `switchHands`：`switchHands removed[名,名...]`——removedDefIds → nameOf；键缺失（旧产物）
 *   ⇒ 裸 `switchHands`（逐字节兼容），空数组 ⇒ `switchHands removed[]`（有效读数）。
 * 其余分支（useSkill / playCard / switchActive / default）逐字节不变。
 *
 * P1-5（2026-09-20）：`useSkill` / `playCard` 行在既有的 `(preview dmgN)` / `(cost N)` /
 * `[EFFECTLESS]` **之后**追加 preview 非伤害信息（`formatPreviewInfo`，格式见其注释）；
 * 无新键（旧产物 / 无 preview）⇒ 逐字节退化为原行。switchActive 不渲染（切换预览不含
 * 伤害/附着信息，且其后缀位留给既有 `→ name` 形态）。
 *
 * 2026-09-29：新增 `elementalTuning` 分支——`elementalTuning discard <名>(<defId>) →<骰面>`
 * （两个键分别缺省时相应段省略；两键都缺 = 旧产物 ⇒ 裸 `elementalTuning` 逐字节兼容）。
 * 这一行让"调和弃掉了哪张牌"进入 LLM 可见面（此前完全不可见）。
 *
 * L1-3/L1-5 K1b：命中规则声明 `then.scoreWeights` 时（`chosen.scoreBreakdown` 存在），
 * 行尾追加**分数分解**段 ` [score S = f:v×w=c + …]`（见 `formatScoreBreakdown`）；
 * 未声明（含全部旧产物）⇒ 行逐字节不变。
 *
 * 2026-10-22（「后台料理 / combatFood」探针批）：`playCard` 行在卡名之后追加**目标段**
 * ` →1404`（`chosen.targetDefIds` 逐个 defId 逗号连接，无空格——与报告钉住的行形态
 * `playCard 莲花酥 →1404` 逐字对齐）。渲染的是 defId 而不是名字：defId 是树侧写
 * `then.target` 的同一个域（nameOf 在旧资产表里可能取不到名字），审计与 reflect 都要
 * 能把它与规则对账。缺键（旧产物 / 目标解析不出）⇒ 无该段 ⇒ 行逐字节退化为旧形态。
 *
 * 2026-10-23（P0 读数链路批）：`useSkill` 行同样在技能名之后追加目标段——主伤害目标
 * （`chosen.mainTargetDefId`）渲染 ` →1404`，技能自选目标（`chosen.targetDefIds`）渲染
 * ` →1309,1404`（形态与 playCard 目标段一致，见 `formatSkillTargets`）。两键皆缺（旧
 * 产物 / 映射失败）⇒ 无该段，行与旧形态逐字节一致。
 */
export function formatChosen(chosen: PlanTraceEntry["chosen"], candidateCount?: number): string {
  if (!chosen) return "(none)"
  // 两键读数走局部加宽类型（解耦 trace.ts 声明的精确形状）
  const lite = chosen as ChosenCostLite
  const line = ((): string => {
    switch (chosen.actionCase) {
      case "useSkill": return `useSkill ${nameOf(chosen.skillDefId)}${formatSkillTargets(lite)}${chosen.previewDamage ? `(preview dmg${chosen.previewDamage})` : ""}${formatPreviewInfo(chosen)}`
      case "playCard": return `playCard ${nameOf(chosen.cardDefId)}${formatPlayCardTarget(lite)}${lite.costSum !== undefined ? ` (cost ${lite.costSum})` : ""}${lite.effectless === true ? " [EFFECTLESS]" : ""}${formatPreviewInfo(chosen)}`
      case "switchActive": return `switchActive → ${nameOf(chosen.targetDefId)}`
      case "selectCard": return `selectCard ${nameOf(chosen.cardDefId)}${candidateCount !== undefined ? ` (of ${candidateCount} candidates)` : ""}`
      case "switchHands": {
        const removed = lite.removedDefIds
        if (removed === undefined) return "switchHands"
        return `switchHands removed[${removed.map((defId) => nameOf(defId)).join(",")}]`
      }
      case "elementalTuning": {
        // 2026-09-29：把"到底弃了哪张牌 / 换成什么骰面"印进决策行。缺键（旧产物）⇒
        // 退化为裸 `elementalTuning`（逐字节兼容）；这是"负收益调和"第一次在
        // LLM 可见面上可读（此前只有下一条条目的 infoFlow 间接可见，且无 defId）。
        if (lite.discardDefId === undefined && lite.targetDiceType === undefined) return "elementalTuning"
        const card = lite.discardDefId !== undefined ? `discard ${nameOf(lite.discardDefId)}(${lite.discardDefId})` : "discard ?"
        return `elementalTuning ${card}${lite.targetDiceType !== undefined ? ` →${lite.targetDiceType}` : ""}`
      }
      default: return chosen.actionCase
    }
  })()
  return line + formatScoreBreakdown(chosen.scoreBreakdown)
}

/**
 * 2026-10-22（「后台料理 / combatFood」探针批）：`playCard` 行的**目标段**（格式被单测钉住）。
 *
 * - 有目标（`targetDefIds` 非空）：` →1404` / 多目标 ` →1309,1404`（逗号连接、无空格；
 *   顺序 = 引擎候选序，见 action-match.ts 的 `characterDefIdsOf`）；
 * - 缺键 / 空数组（旧产物、目标解析不出、目标不是角色实体）：空串 ⇒ 调用行逐字节
 *   退化为旧形态 `playCard 莲花酥 (cost 1)`。
 *
 * 前导空格与 `→` 由本函数负责（调用点直接拼接）。`→` 的形态沿用 switchActive 分支的
 * `→ name` 习惯，但载荷取 **defId**：树侧 `then.target` 也写 defId，两边同域才能对账
 * （名字在旧资产表里可能取不到，且一局里同名角色可能存在）。
 */
function formatPlayCardTarget(chosen: ChosenCostLite): string {
  const targetDefIds = chosen.targetDefIds
  if (targetDefIds === undefined || targetDefIds.length === 0) return ""
  return ` →${targetDefIds.join(",")}`
}

/**
 * 2026-10-23（P0 读数链路批）：`useSkill` 行的**目标段**（格式被单测钉住）。
 *
 * - `mainTargetDefId`（主伤害目标）⇒ ` →1404`；
 * - `targetDefIds`（技能自选目标，非空）⇒ ` →1309,1404`（逗号连接、无空格，形态同
 *   playCard 目标段）；
 * - 两键皆缺 / 列表为空（旧产物、映射失败、技能无目标）⇒ 空串 ⇒ 调用行逐字节
 *   退化为旧形态 `useSkill <名>(preview dmgN)`。
 *
 * 两键同时存在时按「主目标段 → 自选目标段」顺序各出一段（来源不同，不合并、不去重：
 * 合并会丢掉"主伤害目标也在自选目标里"这一读数）。
 */
function formatSkillTargets(chosen: ChosenCostLite): string {
  const main = chosen.mainTargetDefId
  const targetDefIds = chosen.targetDefIds
  const mainSeg = main !== undefined ? ` →${main}` : ""
  const listSeg = targetDefIds !== undefined && targetDefIds.length > 0 ? ` →${targetDefIds.join(",")}` : ""
  return mainSeg + listSeg
}

/**
 * L1-3/L1-5 K1b：加权 tie-break 的**分数分解**行尾段（格式被单测钉住）。
 *
 * - 缺键（未声明 `scoreWeights`，含全部旧产物）⇒ 空串 ⇒ 调用行逐字节不变；
 * - 有分解无特征项（所有声明权重为 0）⇒ ` [score S]`；
 * - 一般形态 ⇒ ` [score S = <feature>:<value>×<weight>=<contribution> + …]`，
 *   顺序 = `SCORE_FEATURE_NAMES` 词表序（`scoring` 的实现序，单一来源见 action-match.ts）。
 *
 * 数值一律 `String(n)`（`-0` 归一为 `0`；非有限数理论上不可达——加权和侧已 `Number.isFinite`
 * 过滤，这里再兜一层渲染成 `?` 而不是 `NaN` 噪声）。
 */
export function formatScoreBreakdown(
  breakdown: { score: number; terms: Array<{ feature: string; weight: number; value: number; contribution: number }> } | undefined,
): string {
  if (breakdown === undefined) return ""
  const num = (n: number) => (typeof n === "number" && Number.isFinite(n) ? String(n === 0 ? 0 : n) : "?")
  if (breakdown.terms.length === 0) return ` [score ${num(breakdown.score)}]`
  const parts = breakdown.terms.map((t) => `${t.feature}:${num(t.value)}×${num(t.weight)}=${num(t.contribution)}`)
  return ` [score ${num(breakdown.score)} = ${parts.join(" + ")}]`
}

/**
 * P1-5（2026-09-20）preview 非伤害信息的紧凑渲染（`formatChosen` 的行尾段，格式被单测钉住）：
 * - 伤害类型 + 附着：` (pyro→aura:pyro)`
 * - 只有伤害类型：` (pyro)`
 * - 只有附着：` (aura:pyro)`
 * - 两者皆无（旧产物 / 无 preview 的动作）：空串 ⇒ 调用行逐字节退化为旧形态。
 *
 * 前导空格由本函数负责（调用点直接拼接）。伤害类型短名含 `physical` / `piercing` / `heal`
 * （恒落口径见 action-match.ts summarizeAction），附着短名含复合附着 `cryo_dendro`。
 */
function formatPreviewInfo(chosen: NonNullable<PlanTraceEntry["chosen"]>): string {
  const damageType = chosen.previewDamageType
  const aura = chosen.previewAura
  if (damageType === undefined && aura === undefined) return ""
  const inner = damageType !== undefined && aura !== undefined
    ? `${damageType}→aura:${aura}`
    : damageType !== undefined
      ? damageType
      : `aura:${aura}`
  return ` (${inner})`
}

/**
 * P1-4（2026-09-20）LLM 可见面的决策点判据（fullDigest 与 modules 的方法过滤**单一来源**）：
 * - `action`：主角面，恒放行（口径不变）；
 * - `switchHands`：起手换牌 / 中层 331804 复用（开局面，旧过滤下对 LLM 全不可见）；
 * - `selectCard` + `first_candidate`：引擎代选点，渲染为一行"引擎代选"说明（不是规则缺口）。
 * `chooseActive` / `rerollDice` 与 selectCard 的异常兜底（其它 policy）**不放行**——
 * 前者由 organizer 证据包的 opening 段覆盖，后者是异常信号，避免稀释决策面。
 */
export function isDigestVisibleEntry(e: PlanTraceEntry): boolean {
  if (e.method === "action") return true
  if (e.method === "switchHands") return true
  return isEngineDelegatedPick(e)
}

/** 引擎代选行的行尾说明（英文；digest 与模块文本共用，防两处措辞漂移） */
export const ENGINE_DELEGATED_NOTE =
  "engine-delegated first candidate (selectCard always picks candidate #1, so it always falls back by construction; excluded from the coverage denominator and from the fallback count — NOT a rule-coverage gap)"

/**
 * trace 条目的 opp.threat 读数 → 紧凑串（无数据返回空串，旧 trace 行为不变）。
 * 口径见 threat.ts 头注释：上界（maxDamage/lethal）/概率估计（burstP/lethalP）而非精确值。
 * lethalP（2026-08-31 新语汇）：概率化致死，主防御触发信号（§10.6）。
 *
 * **token 保持中文是有意设计**（`威胁:` / `斩杀!` / `爆发就绪` / `切后dmg`）：reflect
 * 两变体的说明段逐字引用这些 token（`reflect-system*.md` 的 threat readout 章），
 * 与 digest 其余列已英文化的形态并存——改 token 必须同步改两处说明文字。
 */
export function formatThreat(threat: PlanTraceEntry["threat"]): string {
  if (!threat) return ""
  const parts: string[] = []
  if (threat.maxDamage !== undefined) parts.push(`dmg${threat.maxDamage}`)
  if (threat.lethal) parts.push("斩杀!")
  if (threat.lethalP !== undefined) parts.push(`斩杀P${threat.lethalP}`)
  if (threat.burstReady) parts.push("爆发就绪")
  if (threat.burstP !== undefined) parts.push(`爆发P${threat.burstP}`)
  if (threat.maxDamageAfterSwitch !== undefined) parts.push(`切后dmg${threat.maxDamageAfterSwitch}`)
  return parts.length > 0 ? ` | 威胁:${parts.join("/")}` : ""
}

/**
 * trace 条目的 oppEstimate 读数 → 紧凑串（无数据返回空串，旧 trace 行为不变）。
 * 口径见 opp-estimate.ts 头注：明牌表先验 + 揭示跟踪的逐副本扣减；
 * remaining = 未见证池（对手手牌+牌库）各类别剩余张数，response = 四类关键回应牌
 * 「手牌至少一张」的超几何概率（已与对手牌表求交，0 = 真没有）。
 * token 沿用 digest 的英文短名风格（ev/eq/su/fo/re 五类 + heal/dice/swap/burst 四桶）。
 */
export function formatOppEstimate(est: PlanTraceEntry["oppEstimate"]): string {
  if (!est) return ""
  const r = est.remaining
  const p = est.response
  return ` | 估牌:ev${r.event}/eq${r.equipment}/su${r.support}/fo${r.food}/re${r.resonance}` +
    ` resp heal${p.heal}/dice${p.diceFix}/swap${p.swap}/burst${p.burst}` +
    ` revealed${est.revealed}/unseen${est.unseen}`
}

/**
 * P2-7（mutation 流折叠归因）：trace 条目的增量可选键 `infoFlow` → 紧凑英文归因段
 * `between: <item> | <item> | …`（**全 digest 面单一渲染函数**，reflect fullDigest 与
 * organizer 证据包共用）。无该键 / 空数组（旧产物、段内无白名单事件）⇒ 返回空串，
 * 调用行逐字节退化为旧形态（调用点自行决定分隔符）。
 *
 * 逐项文法（短标记，全部英文；名字经 digest 侧的 nameOf 通道解析 defId）：
 * - `create`：`+<area>[<name>]`（area 缺失不印括号前段）
 * - `remove`：`-<area>[<name>](<reason>)`
 * - `move`：`<reason> <fromArea>→<toArea>[<name>]`
 * - `var`：`var <name>.<varName> <from>→<to>`（from 未知 ⇒ `?`）
 * - `more`：`…+N`（段护栏溢出标记）
 * 尾缀 `×N` 仅在折叠计数 > 1 时出现；`who !== side` 的 create/remove/move 项加 `opp `
 * 前缀（本侧事件不加前缀，避免每条都带冗余 `our`）；`defId` 为 0（引擎脱敏：对手手牌/牌堆
 * hidden）或缺失 ⇒ 名字印 `?`。
 *
 * 2026-09-21 战斗状态 defId 渲染批：`area === "status"`（= core `exposeEntityWhere` 的
 * combatStatus 区，`InfoFlowArea`）的 create/remove/move 项在名字后补 `#<defId>`——
 * 与 digest 的 `status[...]` 同一口径（见 entityLabel）。**只收 status 区**：召唤/支援/
 * 手牌/牌堆/角色区逐字节不变。`var` 项**不带 area 字段**（`InfoFlowItem` 无该键）⇒
 * 无法判定实体是否战斗状态 ⇒ 保持不动（记录在案，不猜）。
 */
export function formatInfoFlow(infoFlow: PlanTraceEntry["infoFlow"], side: 0 | 1): string {
  if (!infoFlow || infoFlow.length === 0) return ""
  return `between: ${infoFlow.map((item) => formatInfoFlowItem(item, side)).join(" | ")}`
}

/**
 * infoFlow 实体引用名（create/remove/move 的方括号内容）：`<name>`，战斗状态区
 * （`area === "status"`）另带 `#<defId>`；defId 为 0（引擎脱敏）/缺失 ⇒ `?`。
 * 与 digest 的 `status[...]` 同一变体分辨口径（entityLabel），`var` 项不走此路。
 */
function infoFlowNameOf(item: InfoFlowItem): string {
  if (item.defId === undefined || item.defId === 0) return "?"
  return item.area === "status" ? `${nameOf(item.defId)}#${item.defId}` : nameOf(item.defId)
}

/** infoFlow 单条 → 短标记（文法见 formatInfoFlow；`count` 缺省 = 1 ⇒ 无尾缀） */
function formatInfoFlowItem(item: InfoFlowItem, side: 0 | 1): string {
  const times = typeof item.count === "number" && item.count > 1 ? `×${item.count}` : ""
  const opp = item.who !== undefined && item.who !== side ? "opp " : ""
  const nameTag = `[${infoFlowNameOf(item)}]`
  switch (item.kind) {
    case "more":
      return `…+${item.count ?? 0}`
    case "create":
      return `${opp}+${item.area ?? ""}${nameTag}${times}`
    case "remove":
      return `${opp}-${item.area ?? ""}${nameTag}(${item.reason ?? "?"})${times}`
    case "move":
      return `${opp}${item.reason ?? "move"} ${item.area ?? "?"}→${item.toArea ?? "?"}${nameTag}${times}`
    case "var":
      return `${opp}var ${nameOf(item.defId)}.${item.varName ?? "?"} ${item.from ?? "?"}→${item.to ?? "?"}${times}`
  }
}

export function formatOracleBest(oracleBest: string): string {
  try {
    const o = JSON.parse(oracleBest) as { actionCase: string; skillDefId?: number; cardDefId?: number; targetDefId?: number }
    switch (o.actionCase) {
      case "useSkill": return `useSkill ${nameOf(o.skillDefId)}`
      case "playCard": return `playCard ${nameOf(o.cardDefId)}`
      case "switchActive": return `switchActive → ${nameOf(o.targetDefId)}`
      default: return o.actionCase
    }
  } catch {
    return oracleBest
  }
}

/** 从 run 目录提取局面级证据（按侧读文件）。engine-only / oracle-lite 模式下 blunderLines
 *  恒为空（逐点 eval 不读），另产 threatLines（斩杀威胁点，引擎派生）；label 用于多对手
 *  组合并时的行前缀。
 *
 *  视角纪律：`side` 只选**哪份归档计划**的 trace / eval 文件；逐局渲染一律按该局
 *  `trace.side`（= 实际执舵侧，`alternateFirstPlayer` 下逐局摆动）——见 `../perspective.js`。 */
export async function extractDecisionEvidence(
  runDir: string,
  side: 0 | 1,
  opts?: EvidenceOptions,
): Promise<{ blunderLines: string[]; fallbackLines: string[]; threatLines: string[] }> {
  const traceName = side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
  // 逐点 eval 读取门控（单一来源 = readsPointwiseEval）：oracle 才读逐点明细；
  // oracle-lite / engine-only 一律不读 ⇒ 逐点面渲染逐字节相同（口径见文件头注）。
  const engineOnly = !readsPointwiseEval(opts?.evidence)
  const evalSuffix = opts?.evalSuffix ? `.${opts.evalSuffix}` : ""
  const evalName = side === 0 ? `plan_eval${evalSuffix}.json` : `plan_eval${evalSuffix}.side1.json`
  const maxBlunders = opts?.maxBlunders ?? 8
  const maxFallbacks = opts?.maxFallbacks ?? 8
  const maxThreats = opts?.maxThreats ?? 8
  const maxPerGame = opts?.maxPerGame ?? 3
  const tag = (g: string) => (opts?.label ? `${opts.label}/${g}` : g)

  const gameDirs = (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()

  const blunderCandidates: Array<{ gap: number; line: string }> = []
  const fallbackLines: string[] = []
  const threatLines: string[] = []
  let fallbackBudget = maxFallbacks
  let threatBudget = maxThreats

  for (const g of gameDirs) {
    const dir = join(runDir, g)
    let trace: PlanTraceFile
    try {
      trace = JSON.parse(await readFile(join(dir, traceName), "utf-8")) as PlanTraceFile
    } catch {
      continue
    }
    // lean trace：从同局 state log 反查回填签名（full / 旧格式恒 no-op）
    await backfillTraceSignatures(dir, trace)
    const entryBySeq = new Map(trace.entries.map((e) => [e.seq, e]))
    // 逐局渲染视角 = 该局执舵侧（trace.side）；`side` 仅用于选文件
    const renderSide = perspectiveSideOf(trace.side, side)

    // ① 高 blunder 决策点（engine-only / oracle-lite：不读逐点 eval——泄漏通道短路）
    //    oracle 对照列来自逐点明细；oracle-lite 的 oracle 读数只走聚合段（本函数不涉）。
    let evalFile: EvalFile | null = null
    if (!engineOnly) {
      try {
        evalFile = JSON.parse(await readFile(join(dir, evalName), "utf-8")) as EvalFile
      } catch {
        evalFile = null
      }
    }
    if (evalFile?.points) {
      const perGame = evalFile.points
        .filter((p) => p.isBlunder)
        .sort((a, b) => (b.visitGap ?? 0) - (a.visitGap ?? 0))
        .slice(0, maxPerGame)
      for (const p of perGame) {
        const entry = entryBySeq.get(p.seq)
        const digest = entry?.stateSignature ? compactStateDigest(entry.stateSignature, renderSide) : "(no state)"
        const rule = p.matchedRule ?? "<fallback>"
        blunderCandidates.push({
          gap: p.visitGap ?? 0,
          line: `[${tag(g)} seq${p.seq}] ${digest} | rule ${rule} | plan choice ${formatChosen(p.chosen)} | oracle best ${formatOracleBest(p.oracleBest)} | visitGap=${p.visitGap?.toFixed(2) ?? "?"}`,
        })
      }
    }

    // ② fallback 局面
    if (fallbackBudget > 0) {
      const fbs = trace.entries
        .filter((e) => e.method === "action" && e.fallbackUsed)
        .slice(0, maxPerGame)
      for (const e of fbs) {
        const digest = e.stateSignature ? compactStateDigest(e.stateSignature, renderSide) : "(no state)"
        const policy = e.fallbackPolicy ? ` (${e.fallbackPolicy})` : ""
        fallbackLines.push(`[${tag(g)} seq${e.seq}] ${digest} | fallback${policy} ${formatChosen(e.chosen)}`)
        fallbackBudget--
        if (fallbackBudget <= 0) break
      }
    }

    // ③ 斩杀威胁点（engine-only / oracle-lite：无逐点 oracle 时防御归因的唯一定量抓手，round23 §10）
    // lethal=上界/安全网，lethalP=概率/主防御触发（§10.6：建议阈值 ≥0.5）
    if (engineOnly && threatBudget > 0) {
      const ths = trace.entries
        .filter((e) => e.method === "action" && (e.threat?.lethal === true || (e.threat?.lethalP ?? 0) >= 0.5))
        .slice(0, maxPerGame)
      for (const e of ths) {
        const digest = e.stateSignature ? compactStateDigest(e.stateSignature, renderSide) : "(no state)"
        const rule = ruleKeyOf(e) ?? "<fallback>"
        threatLines.push(`[${tag(g)} seq${e.seq} t${e.turn}] ${digest} | rule ${rule} | plan choice ${formatChosen(e.chosen)}${formatThreat(e.threat)}${formatOppEstimate(e.oppEstimate)}`)
        threatBudget--
        if (threatBudget <= 0) break
      }
    }
  }

  blunderCandidates.sort((a, b) => b.gap - a.gap)
  return {
    blunderLines: blunderCandidates.slice(0, maxBlunders).map((c) => c.line),
    fallbackLines,
    threatLines,
  }
}

export interface FullDigestResult {
  lines: string[]
  /** action 决策点数（口径不变：**不含** P1-4 放行的 switchHands / selectCard 行） */
  totalPoints: number
  blunders: number
  divergences: number
  /** action 条目中 fallbackUsed 的条数（口径不变；selectCard 代选点不计，见 §P1-4） */
  fallbacks: number
  /** when 全真但 then 零命中的决策点数（两口径都统计；engine-only 的主要信号） */
  thenMissPoints: number
  /** declareEnd 决策数（龟缩化代际监控，round3 护栏） */
  declareEnds: number
  /** 因行数上限被省略的"与 oracle 一致"决策点数（✗/~ 行永远全量保留） */
  omittedAligned: number
  /** V3 compact 模式的全部省略点数；非 V3 不写此键。 */
  omittedPoints?: number
  /**
   * P1-4（增量）：放行渲染的 switchHands / selectCard 行数（不计入 totalPoints）。
   * 无此类条目时省略 ⇒ 旧消费侧按"无"处理。
   */
  switchHandsPoints?: number
  selectCardPoints?: number
}

/**
 * 全量决策点摘要：trace 里每个 action 决策点一行（含 oracle 对照，如有回算）。
 * 与 extractDecisionEvidence 的 top-N 抽样互补——全量流水让 LLM 能发现
 * "同一条规则反复失误但每次 visitGap 不大"的模式（按 gap 排序的 top-N 会漏掉）。
 * 行数超上限时均匀抽样省略 ✓（与 oracle 一致且非分歧）的行，✗/~ 行全量保留。
 * engine-only / oracle-lite 模式：不读 eval，行降级为引擎侧列（digest + 命中规则 + 计划选择 +
 * threat 读数 + thenMiss/fallback 标记）；省略策略改为只保护 thenMiss/fallback 行。
 *
 * P1-4（2026-09-20）：可见面放宽到 `isDigestVisibleEntry`——`switchHands`（起手换牌）
 * 与 `selectCard`（引擎代选）也各渲染一行，此前这两类决策点对 LLM 完全不可见。
 * 体积护栏：这两类行**不计入** totalPoints/fallbacks 等旧读数，且 selectCard 行恒进
 * "可省略"集（aligned=true，超预算时参与均匀抽样），避免高频代选点挤掉 action 信号。
 */
export async function extractFullDigest(
  runDir: string,
  side: 0 | 1,
  opts?: {
    maxLines?: number
    evalSuffix?: string
    evidence?: ReflectEvidenceMode
    label?: string
    /** V3 专用硬上限选点；缺省保持旧版“保护异常行、均匀抽常规行”行为。 */
    v3Compact?: { extremeGameDirs?: ReadonlySet<string> }
  },
): Promise<FullDigestResult> {
  const traceName = side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
  // 逐点 eval 读取门控（单一来源 = readsPointwiseEval）：oracle 才读逐点明细。
  const engineOnly = !readsPointwiseEval(opts?.evidence)
  const evalSuffix = opts?.evalSuffix ? `.${opts.evalSuffix}` : ""
  const evalName = side === 0 ? `plan_eval${evalSuffix}.json` : `plan_eval${evalSuffix}.side1.json`
  const maxLines = opts?.maxLines ?? 420
  const tag = (g: string) => (opts?.label ? `${opts.label}/${g}` : g)

  const gameDirs = (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()

  const rows: Array<{ aligned: boolean; line: string; gameDir: string; round: number; fallback: boolean; thenMiss: boolean; threat: number; engineDelegated: boolean }> = []
  let totalPoints = 0, blunders = 0, divergences = 0, fallbacks = 0, thenMissPoints = 0, declareEnds = 0
  let switchHandsPoints = 0, selectCardPoints = 0

  for (const g of gameDirs) {
    const dir = join(runDir, g)
    let trace: PlanTraceFile
    try {
      trace = JSON.parse(await readFile(join(dir, traceName), "utf-8")) as PlanTraceFile
    } catch {
      continue
    }
    // lean trace：从同局 state log 反查回填签名（full / 旧格式恒 no-op）
    await backfillTraceSignatures(dir, trace)
    // 逐局渲染视角 = 该局执舵侧（trace.side）；`side` 仅用于选文件
    const renderSide = perspectiveSideOf(trace.side, side)
    let evalBySeq: Map<number, EvalPoint> | null = null
    if (!engineOnly) {
      try {
        const ev = JSON.parse(await readFile(join(dir, evalName), "utf-8")) as EvalFile
        if (ev.points) evalBySeq = new Map(ev.points.map((p) => [p.seq, p]))
      } catch {
        // 未跑 oracle：行里不含 oracle 对照
      }
    }

    for (const e of trace.entries) {
      if (!isDigestVisibleEntry(e)) continue
      const engineDelegated = isEngineDelegatedPick(e)
      // 旧读数（totalPoints/fallbacks/declareEnds）口径不变：只数 action 条目
      if (e.method === "action") {
        totalPoints++
        if (e.fallbackUsed) fallbacks++
        if (e.chosen?.actionCase === "declareEnd") declareEnds++
      } else if (engineDelegated) {
        selectCardPoints++
      } else {
        switchHandsPoints++
      }
      const digest = e.stateSignature ? compactStateDigest(e.stateSignature, renderSide) : "(no state)"
      const rule = ruleKeyOf(e) ?? (engineDelegated ? "<engine-pick>" : "<fallback>")
      const thenMiss = e.thenMiss ?? []
      if (thenMiss.length > 0) thenMissPoints++
      let line = `[${tag(g)} seq${e.seq} t${e.turn}] ${digest} | ${rule} | chose ${formatChosen(e.chosen, e.candidateCount)}${formatThreat(e.threat)}${formatOppEstimate(e.oppEstimate)}`
      // 引擎代选说明（两种证据口径都渲染；措辞单一来源 = ENGINE_DELEGATED_NOTE）
      if (engineDelegated) line += ` | ${ENGINE_DELEGATED_NOTE}`
      let aligned = true
      if (engineOnly) {
        // 引擎侧降级行：fallback 档 + thenMiss 标记（这两类行是主要信号，省略时保护）。
        // 引擎代选行不打 <fallback:first_candidate>（上一条 note 已说明，避免与规则缺口混淆）。
        if (e.fallbackUsed && !engineDelegated) line += ` | <fallback:${e.fallbackPolicy ?? "?"}>`
        if (thenMiss.length > 0) line += ` | thenMiss:${thenMiss.join("+")}`
        // 保护集 = action/switchHands 的 fallback 或 thenMiss 行；selectCard 代选行恒可省略
        // （频次可能高——每局多次 selectCard RPC——超预算时参与均匀抽样，不挤掉 action 信号）
        aligned = engineDelegated || (!e.fallbackUsed && thenMiss.length === 0)
      } else {
        const p = evalBySeq?.get(e.seq)
        if (p) {
          if (p.isBlunder) blunders++
          if (p.isDivergence) divergences++
          if (p.alignmentMiss) {
            line += " | oracle misaligned (excluded)"
          } else {
            const gap = p.visitGap != null ? ` gap=${p.visitGap.toFixed(2)}` : ""
            const marker = p.isBlunder ? " ✗" : p.isDivergence ? " ~" : " ✓"
            line += ` | oracle ${formatOracleBest(p.oracleBest)}${gap}${marker}`
            aligned = !p.isBlunder && !p.isDivergence
          }
        }
      }
      // P2-7：**行尾**追加上一决策点之后的 mutation 折叠归因（与 organizer 证据包的
      // appendInfoFlowToRows 同位置、同渲染函数；无 infoFlow 键 ⇒ 空串 ⇒ 行逐字节退化）
      const infoFlow = formatInfoFlow(e.infoFlow, renderSide)
      if (infoFlow !== "") line += ` | ${infoFlow}`
      rows.push({
        aligned,
        line,
        gameDir: g,
        round: e.turn,
        fallback: e.fallbackUsed === true && !engineDelegated,
        thenMiss: thenMiss.length > 0,
        threat: e.threat?.lethal === true ? 1 : (e.threat?.lethalP ?? 0),
        engineDelegated,
      })
    }
  }

  let omittedAligned = 0
  let omittedPoints: number | undefined
  let lines: string[]
  if (opts?.v3Compact !== undefined && rows.length > maxLines) {
    // V3 使用硬上限和高信息密度评分；旧路径仍保留下方逐字相同的异常保护 + 均匀抽样。
    // R1/R2、fallback、thenMiss、高斩杀威胁与极端指标切片所在局优先，时序只用于同分稳定排序。
    const scored = rows.map((row, index) => ({
      index,
      score: (row.fallback ? 120 : 0)
        + (row.thenMiss ? 110 : 0)
        + (row.threat >= 1 ? 105 : row.threat >= 0.5 ? 90 : 0)
        + (row.round === 1 ? 60 : row.round === 2 ? 45 : 0)
        + (opts?.v3Compact?.extremeGameDirs?.has(row.gameDir) ? 35 : 0)
        - (row.engineDelegated ? 40 : 0),
    }))
    const keep = new Set(scored.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, maxLines).map((row) => row.index))
    omittedAligned = rows.filter((row, index) => row.aligned && !keep.has(index)).length
    omittedPoints = rows.length - keep.size
    lines = rows.filter((_, index) => keep.has(index)).map((row) => row.line)
  } else if (rows.length > maxLines) {
    const alignedIdx = rows.map((r, i) => (r.aligned ? i : -1)).filter((i) => i >= 0)
    const room = Math.max(0, maxLines - (rows.length - alignedIdx.length))
    const keepAligned = new Set<number>()
    const take = Math.min(room, alignedIdx.length)
    if (take > 0) {
      const stride = alignedIdx.length / take
      for (let k = 0; k < take; k++) keepAligned.add(alignedIdx[Math.floor(k * stride)])
    }
    omittedAligned = alignedIdx.length - keepAligned.size
    lines = rows.filter((r, i) => !r.aligned || keepAligned.has(i)).map((r) => r.line)
  } else {
    if (opts?.v3Compact !== undefined) omittedPoints = 0
    lines = rows.map((r) => r.line)
  }
  return {
    lines, totalPoints, blunders, divergences, fallbacks, thenMissPoints, declareEnds, omittedAligned,
    ...(omittedPoints !== undefined ? { omittedPoints } : {}),
    // P1-4 增量键：无对应条目时省略（旧消费侧读取形状不变）
    ...(switchHandsPoints > 0 ? { switchHandsPoints } : {}),
    ...(selectCardPoints > 0 ? { selectCardPoints } : {}),
  }
}
