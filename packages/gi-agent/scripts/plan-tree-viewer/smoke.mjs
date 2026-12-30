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
 * smoke.mjs — 查看器纯函数 + manifest 一致性自检（不需要浏览器）。
 *
 * 覆盖：条件/动作的人话格式化、规则链多重集 diff、静态遮蔽判定、层内排序、
 * 分享码解码、manifest 与磁盘 plan 文件的一一对应，以及冗余模式统计
 * （pattern-stats.ts 桥接产物 schema / manifest 合并 / 徽章阈值 / delta / 聚合）。
 *
 * 另覆盖**脚本台账**（骨架 v3，契约 script-ledger.contract.md）：§5.1 冻结纯函数、
 * §3 口径的 REPORT 回归锚点（option-seq-stacked2-20260930 现算）、
 * script-ledger.json × manifest 的数据面对账。
 *
 * 用法：node scripts/plan-tree-viewer/smoke.mjs
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
// 脚本台账（骨架 v3）冻结纯函数走命名空间导入：viewer.js 尚未落地时，
// 下面的分组各自报红（测试先行），而不是整份 smoke 在 import 期炸掉。
import * as VIEWER_API from "./viewer.js"
import {
  stableStringify,
  isAnyOfCond,
  conditionKey,
  flagKey,
  flagChains,
  withFlagSources,
  meshOf,
  diffMeshes,
  shadowedEdgesOf,
  layoutMesh,
  ruleHitKey,
  resolveRuleHit,
  edgeKey,
  ruleIdentity,
  thenKey,
  conditionSimilarity,
  matchChains,
  ruleDelta,
  summarizeMatch,
  diffPlans,
  prevGenOf,
  findShadowed,
  findShadowedInOrder,
  sortLayerChain,
  decodeDeck,
  compactCondBadge,
  buildFlowModel,
  countBy,
  createFormatters,
  CLONE_COVERAGE_WARN,
  CLONE_COVERAGE_BAD,
  cloneCoverageRate,
  cloneBadge,
  statsMetrics,
  statsDelta,
  aggregateStats,
  contrastReadingOf,
  scoreWeightsTextOf,
  adoptionNoteOf,
  discardBurnRiskOf,
} from "./viewer.js"
import {
  mergeStatsIntoManifest,
  discoverDatasets,
  discoveryAudit,
  loadDatasetsConfig,
  matchDatasetRule,
  probeNamedLayout,
  battlePairs,
  battleRunDirs,
  probeLayout,
  LAYOUT_PROBES,
  parseArm,
  ARM_ORDER,
  parsePlanName,
  isPlanDoc,
  formBaseOf,
  buildFormPairs,
  collectDefIds,
  readAnchorSidecar,
  collectReadings,
  collectBattleEvidence,
  collectReflectionArtifacts,
  readTraceDigest,
  readHarnessModel,
  modelSplitKeys,
  scanPlans,
  scanV3,
  isV3EvolutionRoot,
  v3BattleRunDirs,
  chanceSummaryOf,
  isNewIterationArmLabel,
} from "./build-manifest.mjs"
// serve.mjs 的命名布局探针（异步版）：本脚本用它做**双实现一致性**交叉核对。
// import 不会起监听（`IS_MAIN` 守卫），只取纯判据。
import { probeRoot as serveProbeRoot, listDatasetRoots as serveDatasetRoots } from "./serve.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const AGENT_PKG = resolve(HERE, "..", "..")
const OUTPUT_DIR = join(AGENT_PKG, "output")
const VIEWER_DIR = join(OUTPUT_DIR, "_viewer")

let pass = 0
let fail = 0
const ok = (name, cond, extra = "") => {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name} ${extra}`)
  }
}
const eq = (name, actual, expected) =>
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `\n      actual   = ${JSON.stringify(actual)}\n      expected = ${JSON.stringify(expected)}`)

console.log("── 纯函数 ──")

// stableStringify：键序无关
eq("stableStringify 键序无关", stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }))

// ruleIdentity：when 换序等价、then 不同则不等价
const r1 = { priority: 1, when: [{ field: "round", op: "<=", value: 2 }, { field: "dice.total", op: ">=", value: 7 }], then: { action_case: "playCard", card_def_id: 323004 }, reason: "a" }
const r2 = { priority: 9, when: [{ field: "dice.total", op: ">=", value: 7 }, { field: "round", op: "<=", value: 2 }], then: { action_case: "playCard", card_def_id: 323004 }, reason: "b" }
const r3 = { ...r1, then: { action_case: "useSkill", skill_type: "burst" } }
ok("ruleIdentity when 换序等价", ruleIdentity(r1) === ruleIdentity(r2))
ok("ruleIdentity then 不同不等价", ruleIdentity(r1) !== ruleIdentity(r3))

// matchChains：身份相同 / 仅理由 / 仅 priority / 改写 / 新增 / 删除
{
  const base = [r1, r3, { ...r1, then: { action_case: "declareEnd" }, reason: "old" }]
  const cur = [r2, { ...r1, then: { action_case: "declareEnd" }, reason: "new" }, { ...r1, then: { action_case: "elementalTuning" } }]
  const d = matchChains(base, cur)
  eq("match：仅理由变化识别为 reason", d.byIndex.get(0).status, "reason")
  eq("match：仅理由变化识别为 reason（第 2 条）", d.byIndex.get(1).status, "reason")
  eq("match：新规则识别为 added", d.added.join(","), "2")
  eq("match：added 不写进 byIndex（划分互斥）", d.byIndex.has(2), false)
  eq("match：上一代被移除 1 条", d.removed.length, 1)
}
{
  const base = [{ ...r1, priority: 5 }]
  const cur = [{ ...r1, priority: 7 }]
  eq("match：priority 变化识别为 priority", matchChains(base, cur).byIndex.get(0).status, "priority")
}
{
  // 同 then、条件改写 ⇒ 一条 modified（而不是「删一条 + 加一条」）
  const base = [{ priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 7 }, { field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "a" }]
  const cur = [{ priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 8 }, { field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "a" }]
  const d = matchChains(base, cur)
  eq("match：同 then 的条件改写合并为 modified", d.byIndex.get(0).status, "modified")
  eq("match：改写匹配依据为 then", d.byIndex.get(0).basis, "then")
  eq("match：改写不产生 added/removed", [d.added.length, d.removed.length], [0, 0])
  const dd = ruleDelta(base[0], cur[0])
  eq("ruleDelta：条件新增", dd.condAdded.map((c) => c.value), [8])
  eq("ruleDelta：条件删除", dd.condRemoved.map((c) => c.value), [7])
  eq("ruleDelta：then 无字段变化", dd.thenFields.length, 0)
  ok("ruleDelta：priority 未变", dd.priorityChanged === false)
}
{
  // then 字段级旧→新
  const base = [{ priority: 3, when: [], then: { action_case: "playCard", card_def_id: 1, kills: true }, reason: "x" }]
  const cur = [{ priority: 9, when: [], then: { action_case: "playCard", card_def_id: 2, kills: true }, reason: "y" }]
  const dd = ruleDelta(base[0], cur[0])
  eq("ruleDelta：then 变化字段", dd.thenFields.map((f) => f.key), ["card_def_id"])
  eq("ruleDelta：then 字段旧→新", [dd.thenFields[0].from, dd.thenFields[0].to], [1, 2])
  ok("ruleDelta：priority 变化", dd.priorityChanged && dd.priorityFrom === 3 && dd.priorityTo === 9)
  ok("ruleDelta：理由变化与旧值", dd.reasonChanged && dd.reasonFrom === "x" && dd.reasonTo === "y")
}
{
  // 动作不同、条件也不同 ⇒ 不硬凑成 modified（宁可报 added + removed）
  const base = [{ priority: 3, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "playCard" }, reason: "x" }]
  const cur = [{ priority: 3, when: [{ field: "hand.count", op: ">=", value: 5 }], then: { action_case: "declareEnd" }, reason: "z" }]
  const d = matchChains(base, cur)
  eq("match：动作不同不硬凑 modified", [d.added.length, d.removed.length, d.byIndex.size], [1, 1, 0])
}
{
  // 相似度阈值：action_case 相同、then 不同、条件几乎全不同 ⇒ 不匹配（宁可报 added/removed）
  const a = { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "playCard", card_def_id: 1 } }
  const b = { priority: 1, when: [{ field: "hand.count", op: ">=", value: 5 }, { field: "dice.total", op: ">=", value: 3 }], then: { action_case: "playCard", card_def_id: 2 } }
  eq("conditionSimilarity：无交集为 0", conditionSimilarity(a, b), 0)
  const d = matchChains([a], [b])
  eq("match：action_case 同但 then 不同且相似度低于阈值 ⇒ added", [d.added.length, d.removed.length, d.byIndex.size], [1, 1, 0])
  ok("thenKey：逐字相同才算同动作", thenKey(a) !== thenKey(b) && thenKey(a) === thenKey({ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 1 } }))
  // then 逐字相同 ⇒ 无论条件差多少都算同一条被改写（最可信的改写依据）
  const d2 = matchChains([{ ...a, then: b.then }], [b])
  eq("match：then 逐字相同即认定改写（basis=then）", [d2.byIndex.get(0).status, d2.byIndex.get(0).basis], ["modified", "then"])
}
// summarizeMatch 口径
{
  const base = [r1, { ...r1, priority: 3 }, { ...r1, then: { action_case: "declareEnd" } }]
  const cur = [r2, { ...r1, priority: 3 }, { ...r1, then: { action_case: "declareEnd" }, reason: "n" }]
  const c = summarizeMatch(matchChains(base, cur), cur.length)
  eq("summarizeMatch：总变动 = 各状态之和", c.changed, c.added + c.removed + c.modified + c.priority + c.reason)
  eq("summarizeMatch：reason 计数", c.reason, 2)
  eq("summarizeMatch：total 为当前代条数", c.total, cur.length)
}
// 动作规格的健壮性：缺 then 不能渲染成 "unknown unknown"
{
  const fmt = createFormatters({ "333002": ["仙跳墙", "card"] })
  const miss = fmt.action(undefined)
  ok("action(undefined)：给明确文案，不吐 unknown", miss.label !== "unknown" && !miss.parts.includes("unknown"), JSON.stringify(miss))
  ok("action(undefined)：标记为 none", miss.kind === "none")
  // opening 三节（chooseActive/mulligan/reroll）没有 then —— 变更面板必须走专用渲染器
  const mull = fmt.action({ keep: { cardDefId: 333002 }, reason: "留仙跳墙" })
  ok("把 opening 条目误喂给 action() 时也不会出现 unknown 字面量", !JSON.stringify(mull).includes("unknown"))
  // schema 之外的 action_case：原样显示，不拼接重复的 unknown
  const weird = fmt.action({ action_case: "someNewCase" })
  eq("未知 action_case：label 为原值", weird.label, "someNewCase")
  eq("未知 action_case：parts 不重复该值", weird.parts, [])
}

// ── 序列设施 F4：anyOf 析取组 ──
{
  const gA = { anyOf: [{ field: "dice.cryo+omni", op: ">=", value: 3 }, { field: "dice.anemo+omni", op: ">=", value: 3 }] }
  const gA2 = { anyOf: [{ field: "dice.anemo+omni", op: ">=", value: 3 }, { field: "dice.cryo+omni", op: ">=", value: 3 }] }
  const gB = { anyOf: [{ field: "dice.pyro+omni", op: ">=", value: 3 }] }
  ok("isAnyOfCond 识别析取组", isAnyOfCond(gA) && !isAnyOfCond({ field: "round", op: "<=", value: 2 }))
  ok("anyOf：组内换序等价（析取可交换）", conditionKey(gA) === conditionKey(gA2))
  ok("anyOf：不同成员组不同键（旧实现会碰撞成同一个键）", conditionKey(gA) !== conditionKey(gB))
  eq("anyOf 组整体算一个子句（合取里的一项）", [{ field: "round", op: "<=", value: 2 }, gA].map(conditionKey).length, 2)
  ok("anyOf：与同内容的原子条件不混淆", conditionKey(gB) !== conditionKey(gB.anyOf[0]))
  ok(
    "ruleIdentity：anyOf 组参与身份",
    ruleIdentity({ priority: 1, when: [gA], then: {}, reason: "" }) !== ruleIdentity({ priority: 1, when: [gB], then: {}, reason: "" }),
  )
}
// ── 序列设施 F1：sets / setsTurn 参与身份与改写明细 ──
{
  const r = { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "useSkill" }, reason: "x" }
  eq("flagKey：空数组 → undefined（旧产物身份不变）", flagKey([]), undefined)
  eq("flagKey：未给 → undefined", flagKey(undefined), undefined)
  eq("flagKey：排序副本", flagKey(["b", "a"]), ["a", "b"])
  ok(
    "ruleIdentity：when/then 全同、只有 setsTurn 不同 ⇒ 身份不同（不能报未变）",
    ruleIdentity({ ...r, setsTurn: ["fervor"] }) !== ruleIdentity(r),
  )
  ok("ruleIdentity：空 sets 不改变身份（向后兼容）", ruleIdentity({ ...r, sets: [] }) === ruleIdentity(r))
  const d = ruleDelta({ ...r, setsTurn: ["a"] }, { ...r, setsTurn: ["b"], sets: ["g"] })
  eq("ruleDelta：本回合旗标新增", d.setsTurnAdded, ["b"])
  eq("ruleDelta：本回合旗标移除", d.setsTurnRemoved, ["a"])
  eq("ruleDelta：本局旗标新增", d.setsAdded, ["g"])
  // 只改旗标也应被判为一条 modified（走 then 全等的改写匹配）
  const m = matchChains([{ ...r, setsTurn: ["a"] }], [{ ...r, setsTurn: ["b"] }])
  eq("match：只改旗标 ⇒ modified（而不是 added+removed）", [m.byIndex.get(0).status, m.added.length, m.removed.length], ["modified", 0, 0])
}
// ── F1 旗标链：死链尾 / 恒假读 / 作用域不匹配 ──
{
  const plan = {
    rules: [
      { priority: 1, when: [], then: {}, reason: "", sets: ["a"] },
      { priority: 2, when: [{ field: "plan.flag.b", op: "==", value: true }], then: {}, reason: "" },
      { priority: 3, when: [], then: {}, reason: "", setsTurn: ["t1"] },
      { priority: 4, when: [{ anyOf: [{ field: "plan.turnFlag.t1", op: "==", value: true }, { field: "dice.total", op: ">=", value: 3 }] }], then: {}, reason: "" },
      { priority: 5, when: [], then: {}, reason: "", sets: ["x"] },
      { priority: 8, when: [], then: {}, reason: "", sets: ["ghost"] },
      { priority: 6, when: [{ field: "plan.turnFlag.x", op: "==", value: true }], then: {}, reason: "" },
    ],
    phases: [{ phaseId: "p1", when: [], rules: [{ priority: 7, when: [{ field: "plan.flag.a", op: "==", value: true }], then: {}, reason: "" }] }],
  }
  const ch = flagChains(plan)
  const by = new Map(ch.map((c) => [c.name, c]))
  eq("flagChains：列出全部旗标", ch.map((c) => c.name), ["a", "b", "ghost", "t1", "x"])
  ok("flagChains：danglingWrite —— 写了没人读（死链尾）", by.get("ghost").danglingWrite === true && by.get("ghost").reads.length === 0)
  ok("flagChains：被读取的写侧不算死链", by.get("a").danglingWrite === false)
  ok("flagChains：danglingRead —— 读了没人写", by.get("b").danglingRead === true && by.get("b").writes.length === 0)
  ok("flagChains：a 的读侧出现在阶段规则里（跨 global/phase 也算链）", by.get("a").reads.some((x) => x.where.includes("阶段")) && by.get("a").danglingWrite === false)
  ok("flagChains：anyOf 组内的读侧要被算到", by.get("t1").reads.length === 1 && by.get("t1").danglingWrite === false)
  ok("flagChains：作用域不匹配（写 game / 读 turn）", by.get("x").scopeMismatch === true)
  const marked = { field: "plan.flag.marked", op: "==", value: false }
  const chains = flagChains({
    opening: { reroll: [{ when: [marked] }] },
    intents: [{ id: "first_contact", entry_when: [marked], next: [{ to: "lane", condition: [marked] }],
      rules: [{ priority: 4, then: { action_case: "useSkill", skill_def_id: 14032 }, sets: ["marked"],
        thenFallbacks: [{ then: { action_case: "switchActive", target: 1403 }, setsTurn: ["marked"] }] }] }],
    phases: [{ phaseId: "p", when: [marked] }],
  })
  const local = withFlagSources(VIEWER_API.createFormatters({ 14032: ["星斗归位", "skill"] }), chains)
  const chip = local.condition({ anyOf: [marked] }).anyOf[0]
  eq("旗标：重投、意图入口、转移和阶段入口均计入读取", chains[0].reads.length, 4)
  ok("旗标：来源包含技能、意图与规则号，不串回合作用域", chip.label.includes("星斗归位") && chip.source.includes("first_contact #4") && !chip.source.includes("备选"))
  ok("旗标：备选独立写入", local.condition({ ...marked, field: "plan.turnFlag.marked" }).source.includes("备选1"))
  // 覆盖反射层 / selectCard / onDefeatChooseActive / budget / handPolicy / intent.handPolicy / localSearch / chance / roles
  const extFlag = { field: "plan.flag.ext", op: "==", value: false }
  const extChains = flagChains({
    reflexRules: [{ priority: 1, when: [extFlag], then: { action_case: "declareEnd" }, sets: ["rf"], thenFallbacks: [{ then: { action_case: "declareEnd" }, setsTurn: ["rfTurn"] }] }],
    intents: [{ id: "i1", handPolicy: { preferDiscard: [{ cardDefId: 332001, when: [extFlag] }] } }],
    selectCard: [{ when: [extFlag], choose: { cardDefId: 332001 } }],
    onDefeatChooseActive: [{ when: [extFlag], targetDefId: 1104 }],
    budget: { perTurn: [{ when: [extFlag], diceMax: 6 }] },
    handPolicy: { protect: [{ cardDefId: 332001, when: [extFlag] }] },
    localSearch: { when: [extFlag] },
    chance: { kind: "chance", id: "c0", when: [extFlag], branches: [{ id: "b0", when: [extFlag], continuation: { kind: "decision", id: "d0", candidates: [{ id: "a0", continuation: { kind: "chance", id: "c1", when: [extFlag], branches: [] } }] } }] },
    roles: { switchTriggers: [{ to: 1104, when: [extFlag], reason: "r" }] },
  })
  const extBy = new Map(extChains.map((c) => [c.name, c]))
  eq("flagChains：补齐 reflex/selectCard/onDefeat/budget/handPolicy/localSearch/chance/roles 全部读取位", extBy.get("ext").reads.length, 11)
  ok("flagChains：reflexRules 主写与备选写均计入", extBy.get("rf").writes.length === 1 && extBy.get("rfTurn").writes.length === 1)
  const viewerSrc = readFileSync(new URL("./viewer.js", import.meta.url), "utf8")
  ok("viewer.js：不再将 danglingRead 误写成恒假永不触发", !viewerSrc.includes("该条件在本树内恒假，依赖它的规则永不触发"))
  eq("flagChains：本树只用 1 个旗标时长度为 1", flagChains({ rules: [{ priority: 1, when: [{ field: "plan.flag.z", op: "==", value: true }], then: {}, reason: "" }], phases: [] }).length, 1)
}

// prevGenOf：L1 的默认基准规则（r1→r0、r2→r1、r0 无）
eq("prevGenOf：r2 的上一代", prevGenOf(["r0", "r1", "r2"], "r2"), "r1")
eq("prevGenOf：r1 的上一代", prevGenOf(["r0", "r1", "r2"], "r1"), "r0")
eq("prevGenOf：r0 无上一代", prevGenOf(["r0", "r1", "r2"], "r0"), null)
eq("prevGenOf：缺号时取更早的最近一代", prevGenOf(["r0", "r2"], "r2"), "r0")
// diffPlans：全局 + 阶段 + 开局
{
  const base = {
    rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "g" }],
    phases: [{ phaseId: "p1", when: [{ field: "round", op: "<=", value: 2 }], rules: [{ priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "p" }] }],
    opening: { chooseActive: [{ characterDefId: 1104, reason: "a" }], mulligan: [{ keep: { cardDefId: 1 }, reason: "k" }], reroll: [] },
  }
  const cur = {
    rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "g" }],
    phases: [{ phaseId: "p1", when: [{ field: "round", op: "<=", value: 3 }], rules: [{ priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "p" }] }],
    opening: { chooseActive: [{ characterDefId: 1105, reason: "a" }], mulligan: [{ keep: { cardDefId: 1 }, reason: "k" }], reroll: [] },
  }
  const d = diffPlans(base, cur)
  eq("diffPlans：全局链无变动", d.groups.find((g) => g.key === "global").counts.changed, 0)
  ok("diffPlans：阶段闸条件变化被识别", d.groups.find((g) => g.key === "phase:p1").gateChanged === true)
  eq("diffPlans：开局变动计入总数", d.totals.openingChanged, 2)
  ok("diffPlans：changed 标记为真", d.changed === true)
  eq("diffPlans：出战链判定为 -1/+1", [d.opening.chooseActive.removed.length, d.opening.chooseActive.added.length], [1, 1])
}

// ── GamePlanV2 意图网 ──
{
  const R = (p, then = { action_case: "declareEnd" }) => ({ priority: p, when: [], then, reason: "" })
  const v2 = {
    version: "GamePlanV2",
    rules: [R(10)],
    phases: [],
    opening: {},
    intents: [
      { id: "burst_now", kind: "burst", entry_priority: 2100, entry_when: [{ field: "self.active.energy", op: ">=", value: 3 }], rules: [R(5), R(6)], next: [{ condition: [], to: "pivot", priority: 100 }], success_when: [{ field: "self.active.energy", op: "==", value: 0 }] },
      {
        id: "pivot",
        kind: "pivot",
        entry_priority: 1800,
        entry_when: [{ field: "round", op: ">=", value: 3 }],
        rules: [R(7)],
        // priority 200 的恒真边把同源更低的两条边全部遮蔽（§6.2 的「恒真边遮蔽」）
        next: [
          { condition: [], to: "burst_now", priority: 10 },
          { condition: [{ field: "round", op: ">=", value: 5 }], to: "survive", priority: 20 },
          { condition: [], to: "survive", priority: 200 },
        ],
        horizon: { min: 0, max: 2 },
      },
      { id: "survive", kind: "survive", entry_priority: 2400, entry_when: [], rules: [R(9)], next: [], interrupt_when: [{ field: "opp.threat.lethal", op: "==", value: true }] },
      { id: "ghost", kind: "setup", entry_priority: 1000, entry_when: [], rules: [], next: [{ condition: [], to: "nope", priority: 1 }] },
      { id: "lonely", kind: "setup", entry_priority: 50, entry_when: [{ field: "round", op: ">=", value: 99 }], rules: [], next: [] },
    ],
  }
  const mesh = meshOf(v2)
  eq("meshOf：意图条数", mesh.nodes.length, 5)
  eq("meshOf：边条数", mesh.edges.length, 5)
  eq("meshOf：局部规则合计", mesh.ruleCount, 4)
  // 顺序无语义：入口按 entry_priority 降序，而不是数组顺序
  eq("meshOf：入口仲裁序按 entry_priority 降序", mesh.entryOrder.map((n) => n.id), ["survive", "burst_now", "pivot", "ghost", "lonely"])
  // §6.2：E_eff = 非恒真入口 ∪ {恒真族里优先级最高者}；其余恒真入口被遮蔽
  eq("meshOf：恒真族优先级最高者 = survive", mesh.tautologicalEntry?.id, "survive")
  eq("meshOf：只有「非赢家」的恒真入口被遮蔽", [...mesh.shadowedIds], ["ghost"])
  // E_eff 的内部顺序 = 非恒真入口（声明序）+ 恒真赢家；展示序另由 entryOrder 给出
  eq("meshOf：有效入口 = 非恒真入口 + 恒真赢家", mesh.effectiveEntries.map((n) => n.id), ["burst_now", "pivot", "lonely", "survive"])
  // 可达性闭包（沿全部声明边，含被遮蔽边）：ghost 无人指向、也不在 E_eff ⇒ 不可达
  eq("meshOf：机械不可达 = ghost", mesh.unreachableIntents.map((n) => n.id), ["ghost"])
  eq("meshOf：孤立意图 = lonely（无入边无出边）", mesh.orphanIntents.map((n) => n.id), ["lonely"])
  eq("meshOf：未闭合边被识别", mesh.danglingEdges.map((e) => `${e.from}->${e.to}`), ["ghost->nope"])
  ok("meshOf：有未闭合边 ⇒ hasIssue", mesh.hasIssue === true)
  ok("meshOf：V1（无 intents）返回 null", meshOf({ rules: [], opening: {} }) === null)

  // 恒真边遮蔽：priority 200 的恒真边 ⇒ 同源更低的两条边永不求值
  const sh = shadowedEdgesOf(mesh.byId.get("pivot").edges)
  eq("shadowedEdgesOf：恒真边遮蔽同源低优先级边", [...sh.values()].map((e) => e.priority), [200, 200])
  ok("shadowedEdgesOf：不做条件蕴含判定（非恒真边不被互判）", shadowedEdgesOf([{ from: "a", to: "b", priority: 5, idx: 0, condition: [{ field: "round", op: ">=", value: 3 }] }, { from: "a", to: "c", priority: 1, idx: 1, condition: [{ field: "round", op: ">=", value: 5 }] }]).size === 0)

  // 分层：入口从第 0 层展开，回边剪掉不参与分层（有环也不发散、也不塌成一列）
  const lay = layoutMesh(mesh)
  eq(
    "layoutMesh：入口展开成有向无环骨架（而不是全挤在第 0 列）",
    ["burst_now", "pivot", "survive", "lonely"].map((id) => lay.level.get(id)),
    [0, 1, 2, 0],
  )
  ok("layoutMesh：确实分出多列", lay.maxLevel >= 2, `maxLevel=${lay.maxLevel}`)
  eq("layoutMesh：ghost 不可达 ⇒ 落到末列", lay.level.get("ghost"), lay.maxLevel)
  ok("layoutMesh：有环时层数不发散", lay.maxLevel <= mesh.nodes.length, `maxLevel=${lay.maxLevel}`)
  // 环（burst_now ⇄ pivot）被就地剪掉：不会互相把对方推到 maxLevel
  ok("layoutMesh：环不把成员推到深度上限", lay.level.get("burst_now") === 0 && lay.level.get("pivot") === 1)
  // 无任何声明边 ⇒ 只有一个入口列（此时分列没有语义，保持一列并靠图例说明）
  const noEdge = meshOf({
    rules: [],
    opening: {},
    intents: [
      { id: "a", entry_priority: 3, entry_when: [{ field: "round", op: ">=", value: 1 }], rules: [] },
      { id: "b", entry_priority: 2, entry_when: [{ field: "round", op: ">=", value: 2 }], rules: [] },
      { id: "c", entry_priority: 1, entry_when: [{ field: "round", op: ">=", value: 3 }], rules: [] },
    ],
  })
  const lay2 = layoutMesh(noEdge)
  eq("layoutMesh：无声明边 ⇒ 单列（三层同列）", [lay2.level.get("a"), lay2.level.get("b"), lay2.level.get("c")], [0, 0, 0])

  // ruleHitKey：与 rule-key.ts 的 formatRuleKey 逐字对齐
  eq("ruleHitKey：全局", ruleHitKey({ scope: "global", priority: 16 }), "global:16")
  eq("ruleHitKey：阶段", ruleHitKey({ scope: "phase", phaseId: "early_game", priority: 20 }), "phase:early_game:20")
  eq("ruleHitKey：意图局部", ruleHitKey({ scope: "global", priority: 10, intentId: "freeze_window" }), "intent:freeze_window:global:10")
  eq("ruleHitKey：opening 恒 0", ruleHitKey({ scope: "opening", priority: 99 }), "opening:0")
  eq("ruleHitKey：portfolio 层前缀", ruleHitKey({ scope: "global", priority: 5, layerPrefix: "single:hongniu:" }), "single:hongniu:global:5")

  // diffMeshes：新增 / 删除 / 改写 / 边变化
  const v2b = JSON.parse(JSON.stringify(v2))
  v2b.intents[0].rules.push(R(8)) // burst_now：局部链 +1
  v2b.intents[0].entry_priority = 2200 // burst_now：入口优先级变
  v2b.intents[1].next = [{ condition: [], to: "survive", priority: 5 }] // pivot：出边整组换掉
  v2b.intents.push({ id: "fresh", kind: "convert", entry_priority: 500, rules: [R(3)] })
  v2b.intents = v2b.intents.filter((i) => i.id !== "ghost")
  const md = diffMeshes(v2, v2b)
  eq("diffMeshes：新增意图", md.added.map((n) => n.id), ["fresh"])
  eq("diffMeshes：删除意图", md.removed.map((n) => n.id), ["ghost"])
  eq("diffMeshes：改写意图 = 变入口的 + 换边的", md.changed.map((c) => c.cur.id), ["burst_now", "pivot"])
  const bn = md.changed.find((c) => c.cur.id === "burst_now")
  ok("diffMeshes：entry_priority 变化被识别", bn.fields.some((f) => f.key === "entry_priority" && f.from === 2100 && f.to === 2200))
  eq("diffMeshes：局部规则新增 1 条", bn.counts.added, 1)
  const pv = md.changed.find((c) => c.cur.id === "pivot")
  // 新边 `→survive@5` 与旧边 `→survive@20` 按 to 配对 ⇒ 记成「改写」，其余两条记成删除
  eq("diffMeshes：出边按 to 配对（删 2 / 改 1 / 加 0）", [pv.edgesRemoved.length, pv.edgesChanged.length, pv.edgesAdded.length], [2, 1, 0])
  eq("diffMeshes：边改写记录 priority 旧→新", [pv.edgesChanged[0].priorityFrom, pv.edgesChanged[0].priorityTo], [20, 5])
  eq("diffMeshes：总变动数 = 1 增 + 1 删 + 2 改", md.totals.changedAll, 4)
  eq("diffMeshes：未变意图", md.totals.same, 2)

  // V1 → V2：整段新增
  const cross = diffMeshes({ rules: [], opening: {} }, v2)
  ok("diffMeshes：V1→V2 标记为整段新增", cross.available === false && cross.base === null && cross.cur !== null)
  eq("diffMeshes：整段新增时意图全在 added", cross.totals.added, 5)
  eq("diffMeshes：双方都无意图网 ⇒ null", diffMeshes({}, {}), null)

  // diffPlans 把意图网计数并进 totals.changed（否则「全局链没动」会被报成本代无变动）
  const dp = diffPlans(v2, v2b)
  ok("diffPlans：意图网变动计入 totals.changed", dp.totals.changed > 0 && dp.changed === true)
  eq("diffPlans：意图网子计数透传", [dp.totals.mesh.added, dp.totals.mesh.removed, dp.totals.mesh.changed], [1, 1, 2])
  ok("diffPlans：mesh 明细挂在 delta.mesh 上", dp.mesh && dp.mesh.added.length === 1)

  // 形态对：同一 formBase 下的 V1/V2 才互为一对
  const pairs = buildFormPairs([
    { key: "k1", form: "V1", formBase: "d0s1", layer: "single", label: null, gen: "r0" },
    { key: "k2", form: "V2", formBase: "d0s1", layer: "single", label: null, gen: "r0" },
    { key: "k3", form: "V1", formBase: "d9s9", layer: "single", label: null, gen: "r0" },
  ])
  eq("buildFormPairs：同 base 同代互为形态对", pairs["d0s1|single||r0"], { V1: "k1", V2: "k2" })
  ok("buildFormPairs：只有单侧的形态不成对", pairs["d9s9|single||r0"] === undefined)

  // collectDefIds：条件字段路径里的 id 与 then 槽位里的 id 都要收
  const ids = collectDefIds({ rules: [{ priority: 1, when: [{ field: "hand.hasCard.321011", op: ">=", value: 1 }, { field: "self.characters.1104.energy", op: ">=", value: 2 }], then: { action_case: "playCard", card_def_id: 332004 }, reason: "" }], intents: [{ rules: [{ then: { action_case: "useSkill", skill_def_id: 11042 } }] }] })
  ok("collectDefIds：卡面 / 角色 / 技能 id 全收", [321011, 1104, 332004, 11042].every((i) => ids.has(i)), [...ids].join(","))
}

// findShadowed：前序更宽（条件子集）⇒ 后序不可达；恒真 ⇒ 其后全部不可达
{
  const rules = [
    { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: {} },
    { priority: 2, when: [{ field: "round", op: "<=", value: 2 }, { field: "dice.total", op: ">=", value: 7 }], then: {} },
    { priority: 3, when: [{ field: "round", op: ">=", value: 4 }], then: {} },
  ]
  const sh = findShadowed(rules)
  eq("findShadowed：被前序更宽条件吞掉的规则判为遮蔽", sh.get(1), 0)
  ok("findShadowed：不相关规则不判遮蔽", !sh.has(2))
}
{
  const sh = findShadowed([{ priority: 1, when: [], then: {} }, { priority: 2, when: [{ field: "round", op: ">=", value: 4 }], then: {} }])
  eq("findShadowed：恒真规则遮蔽其后全部", sh.get(1), 0)
}
{
  // 回归：产物里 priority 与数组顺序并不一致（实测 priority 88 的规则排在 65.5 之前），
  // 判定必须按 priority 而不是数组序，且返回键始终是原始下标。
  const broad = { priority: 60, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "declareEnd" } }
  const narrow = {
    priority: 62,
    when: [{ field: "dice.total", op: ">=", value: 3 }, { field: "hand.count", op: ">=", value: 2 }],
    then: { action_case: "elementalTuning" },
  }
  eq("findShadowed：宽条件前序规则遮蔽后序窄规则", findShadowed([broad, narrow]).get(1), 0)
  eq("findShadowed：与数组顺序无关，键仍为原始下标", findShadowed([narrow, broad]).get(0), 1)
  eq("findShadowedInOrder：不重排，窄条件在前时不判遮蔽", findShadowedInOrder([narrow, broad]).size, 0)
  eq("findShadowedInOrder：传入真实求值序时正确判定", findShadowedInOrder([broad, narrow]).get(1), 0)
  eq("findShadowed：宽窄不构成子集时不判遮蔽", findShadowed([narrow, { priority: 90, when: [{ field: "round", op: ">=", value: 4 }], then: {} }]).size, 0)
}

// sortLayerChain：phase 规则前置，再按 priority 稳定排序
{
  const plan = {
    phases: [{ phaseId: "early", rules: [{ priority: 30, when: [], then: {}, reason: "p30" }] }],
    rules: [{ priority: 1, when: [], then: {}, reason: "g1" }, { priority: 30, when: [], then: {}, reason: "g30" }],
  }
  const order = sortLayerChain(plan).map((e) => e.rule.reason)
  eq("sortLayerChain：priority 为主键、phase/global 平序为准", order, ["g1", "p30", "g30"])
}

// countBy
eq("countBy 聚合与排序", countBy([2, 1, 2, 2, 1]), [[2, 3], [1, 2]])

// 格式化：字段 / 动作
{
  const fmt = createFormatters({ "322007": ["提米", "card"], "1104": ["重云", "character"], "11042": ["重华叠霜", "skill"], "333002": ["仙跳墙", "card"] })
  eq("格式化：骰子元素费用字段", fmt.fieldInfo("dice.cryo+omni").label, "冰骰 + 万能骰（元素费用标准写法）")
  eq("格式化：骰子元素费用字段分类", fmt.fieldInfo("dice.cryo+omni").cat, "dice")
  eq("格式化：出战 HP 字段", fmt.fieldInfo("self.active.hp").label, "我方出战 HP")
  eq("格式化：对手威胁字段分类", fmt.fieldInfo("opp.threat.lethalP").cat, "threat")
  eq("格式化：手牌指定牌", fmt.fieldInfo("hand.hasCard.322007").label, "手牌有「提米」")
  eq("格式化：指定角色字段带名称", fmt.fieldInfo("self.characters.1104.energy").label, "我方「重云」充能")
  eq("格式化：未知字段回填原名", fmt.fieldInfo("foo.bar").label, "foo.bar")
  eq("格式化：动作 useSkill+skill_def_id", fmt.action({ action_case: "useSkill", skill_def_id: 11042, skill_type: "elemental_skill" }).parts.join(" "), "重华叠霜 元素战技")
  eq("格式化：动作 playCard 带 kills", fmt.action({ action_case: "playCard", card_def_id: 333002, kills: true }).mods, ["需击倒"])
  // switchActive 的目标**只渲染一次**：早期版本 parts 里是「→ 」、target 里是「目标 「重云」」，
  // 同一目标画两遍。现在统一走 parts，target 恒为 null。
  {
    const a = fmt.action({ action_case: "switchActive", target: 1104 })
    eq("格式化：动作 switchActive 目标只出现一次", a.parts.join(" "), "→ 「重云」")
    eq("格式化：动作 switchActive 不再重复目标行", a.target, null)
  }
  {
    const a = fmt.action({ action_case: "switchActive" })
    eq("格式化：动作 switchActive 无目标", a.parts.join(" "), "→ 任意角色")
  }
  // 软偏好反应与无效化逃生口必须可见（否则「改了但看起来没变」）
  eq(
    "格式化：prefer_reaction 走中文词表",
    fmt.action({ action_case: "useSkill", prefer_reaction: ["melt", "lunar_bloom"] }).mods,
    ["偏好反应 融化/月绽放"],
  )
  eq("格式化：allow_effectless 显式 true 才画", fmt.action({ action_case: "playCard", allow_effectless: true }).mods, ["放行无效化候选"])
  eq("格式化：allow_effectless 缺省/false 不画", fmt.action({ action_case: "playCard", allow_effectless: false }).mods, [])
  // skill_type 只在 parts 出现一次（旧版 parts 与 mods 各画一遍）
  eq("格式化：useSkill 的 skill_type 不重复", fmt.action({ action_case: "useSkill", skill_def_id: 11042, skill_type: "elemental_skill" }).mods, [])
  eq("格式化：switchActive 的 target 不重复（字符串形态）", fmt.action({ action_case: "switchActive", target: "opponent.active" }).parts.join(" "), "→ opponent.active")
  ok("格式化：显示原始 id 开关生效", (() => { fmt.setRawIds(true); const v = fmt.idName(322007); fmt.setRawIds(false); return v === "提米(322007)" })())
}

// ── F10 尺度勘误：arena 对比读数必须现算全尺度 ──
{
  // 真实样本（facility-ab-20260918/arena-d0，勘误前产物）：
  // deltaLogit=0.6007738604289302 → 全尺度 (2σ(Δθ)−1)·100 = 29.1667pp；
  // 存储值 14.5833 = 半尺度。
  const r = contrastReadingOf({ a: "new", b: "old", deltaLogit: 0.6007738604289302, seLogit: 0.30179727289671415, deltaWRppStored: 14.583333333333337 })
  ok("F10：勘误前报告的 ΔWRpp 被重算成全尺度", Math.abs(r.pp - 29.166666) < 1e-4, `pp=${r.pp}`)
  ok("F10：存储的半尺度值被标为需要重算", r.corrected === true && Math.abs(r.storedPp - 14.583333) < 1e-3, `stored=${r.storedPp}`)
  // 端点 = (2σ(Δθ ∓ 1.96·se) − 1)·100 —— 非对称（logistic 反变换的结果），
  // 且必须**不是** 2× 存储半尺度 ci95（那会把区间也放大一倍）。
  ok(
    "F10：CI 走 logistic 反变换端点（含点估计、非对称、非 2× 存储值）",
    r.ci && r.ci[0] < r.pp && r.pp < r.ci[1] && Math.abs(r.ci[0] - 0.4626) < 0.01 && Math.abs(r.ci[1] - 53.4303) < 0.01,
    JSON.stringify(r.ci),
  )
  // 勘误后产物（ci95Method === "logistic"）：无需重算
  const r2 = contrastReadingOf({ deltaLogit: 0.6007738604289302, seLogit: 0.30179727289671415, ci95Method: "logistic" })
  ok("F10：勘误后产物不标 legacy", r2.corrected === false, String(r2.corrected))
  // 比勘误更早（连 deltaLogit 都没有）⇒ 只能显示存储值并警示
  const r3 = contrastReadingOf({ deltaWRppStored: 12 })
  ok("F10：无 deltaLogit 时标 unknown（半尺度未重算）", r3.unknown === true && r3.pp === 12 && r3.ci === null, JSON.stringify(r3))
  ok("F10：无 seLogit 时给点估计但不给区间", contrastReadingOf({ deltaLogit: 0.5 }).ci === null)
}

// ── 开场/选牌的变更身份：when 必须进身份（P2-8 / P2-9）──
{
  const basePlan = {
    version: "GamePlanV1", planId: "a", parentPlanId: null, createdAt: "", author: "m",
    context: {}, predictions: {}, rules: [], phases: [], fallback: { policy: "baseline" },
    opening: {
      chooseActive: [],
      // 同一个 keep，只多了一条 when ⇒ 必须报「变了」，不能报「未变」
      mulligan: [{ keep: { cardDefId: 333002 }, reason: "keep food" }],
      reroll: [],
    },
  }
  const curPlan = {
    ...basePlan,
    planId: "b",
    opening: {
      chooseActive: [],
      mulligan: [{ when: [{ field: "dice.total", op: ">=", value: 5 }], keep: { cardDefId: 333002 }, reason: "keep food" }],
      reroll: [],
    },
    selectCard: [{ when: [], choose: { cardTag: "food" }, reason: "any food" }],
  }
  const d = diffPlans(basePlan, curPlan)
  // changed = added + removed（同一 keep 换了身份 ⇒ 一增一删，计 2）
  eq("P2-8：mulligan 只加 when 也算变动", d.opening.mulligan.changed, 2)
  eq("P2-9：selectCard 新增计入 opening 变动", d.opening.selectCard.changed, 1)
  ok("P2-9：selectCard 的变动计入总额", d.totals.openingChanged === 3, `openingChanged=${d.totals.openingChanged}`)
  ok("P2-9：只有 selectCard 变化时整棵树报「有变动」", d.changed === true)
}

// ── 意图网 diff：evidence 进比对（改了来源不能报「未变」）──
{
  const mk = (evidence) => ({
    version: "GamePlanV2", planId: "x", rules: [], phases: [],
    intents: [{ id: "i1", kind: "setup", entry_priority: 1, entry_when: [], rules: [], evidence }],
  })
  const d = diffMeshes(mk({ source: "author" }), mk({ source: "skeleton" }))
  eq("意图网 evidence 变化被识别为 modified", d.totals.changed, 1)
  ok("意图网 evidence 出现在 field 列表里", d.changed[0].fields.some((f) => f.key === "evidence"), JSON.stringify(d.changed[0].fields.map((f) => f.key)))
  const same = diffMeshes(mk({ source: "author" }), mk({ source: "author" }))
  eq("意图网 evidence 相同时仍算未变", same.totals.changed, 0)
}

// 数据集发现与三种树布局（portfolios / plans / battles）
{
  const discovered = discoverDatasets()
  ok("discoverDatasets 找到数据集", discovered.length > 0, discovered.map((d) => `${d.name}:${d.layout}`).join(" "))
  ok("同一索引里出现多种布局", new Set(discovered.map((d) => d.layout)).size >= 2)
  ok("跳过下划线前缀目录", discovered.every((d) => !d.name.startsWith("_")))
  // 布局优先级：portfolios > plans > battles。
  // `plans/` 是规范原档，`battles/` 是跑到过它的 run 归档——同一个数据集两者都有时
  // 必须选 plans，否则同一棵树会被索引两次。
  const seq = discovered.find((d) => d.name.startsWith("seq-fields"))
  if (seq) {
    ok("seq-fields 判定为 plans 布局（plans 优先于 battles）", seq.layout === "plans", seq.layout)
    ok("battlePairs 列出含 plan.side*.json 的批", battlePairs(join(OUTPUT_DIR, seq.name)).length > 0)
  }
  const p4 = discovered.find((d) => d.name.startsWith("mesh-v2-p4"))
  ok("mesh-v2-p4 被自动发现", Boolean(p4), discovered.map((d) => d.name).join(" "))
  ok("mesh-v2-p4 判定为 plans 布局", p4?.layout === "plans", p4?.layout)

  // ── 两层发现：编排器（plan-iterate / anchor-experiment）把实验根又套了一层 ──
  // 现场：output/mini-tournament-20260919/ 下只有 base-run/ 与 iterate/，
  // 旧实现只看 <数据集>/plans，整个数据集对查看器不可见。
  const mini = discovered.filter((d) => d.name.startsWith("mini-tournament-20260919/"))
  ok(
    "嵌套实验根被发现（mini-tournament-20260919/{base-run,iterate}）",
    mini.length >= 2 && mini.every((d) => d.layout === "plans"),
    mini.map((d) => `${d.name}:${d.layout}`).join(" ") || "（无）",
  )
  ok("嵌套数据集的 id 是相对 output 的路径", mini.every((d) => d.name.includes("/")))
  // 嵌套层**只认 plans/**：交叉评估目录（`batches/<臂>/<模型对>/<卡组对>/`）的目录名
  // 不是代际坐标，认了会产出「deepseek-…__deepseek-…/d0-d1」这种代际名
  ok(
    "嵌套层不把 batches 当树源（交叉评估目录名不是代际坐标）",
    !discovered.some((d) => d.name.startsWith("anchor-exp-v40/cross")),
    discovered.map((d) => d.name).join(" "),
  )
  // 布局优先级：plans 与 battles 同时在时必须选 plans（否则同一棵树会被索引两次）。
  // 注意 `battles` 是**兜底**布局——当前语料里没有只带 battles/ 的数据集，
  // 所以这里测的是 probeLayout 的判据本身，不是语料事实。
  eq("probeLayout：plans 与 battles 同时在 ⇒ 选 plans", probeLayout(join(OUTPUT_DIR, "mesh-v2-p4-tournament-20260915")), "plans")
  eq("probeLayout：三种布局都没有 ⇒ null", probeLayout(join(OUTPUT_DIR, "docs")), null)
  // `batches/` 与 `battles/` 同义：编排器（anchor-experiment / plan-iterate）用前者
  ok("LAYOUT_PROBES 把 batches 视作 battles 布局", LAYOUT_PROBES.some((p) => p.dir === "batches" && p.layout === "battles"))

  // 手臂词表要认 anchor / ctrl（anchor-experiment 的两条臂）
  eq("parseArm 认 anchor 臂", parseArm("anchor-ctrl", 0).arm, "anchor")
  eq("parseArm 认 ctrl 臂", parseArm("anchor-ctrl", 1).arm, "ctrl")
  eq("parseArm 认 anchor-anchor", parseArm("anchor-anchor", 0).arm, "anchor")
  ok("ARM_ORDER 把 ctrl 排在 anchor 之前（对照先于处置）", ARM_ORDER.indexOf("ctrl") < ARM_ORDER.indexOf("anchor"))
  // 嵌套 run 目录（battles/<分组>/<手臂>/plan.side*.json）也要被递归找到
  const runs = battleRunDirs(join(OUTPUT_DIR, "mesh-v2-p4-tournament-20260915"))
  ok("battleRunDirs 递归找到嵌套 run 目录", runs.length > 0 && runs.some((r) => r.rel.includes("/")), `${runs.length} 个`)

  // run 归档根不止 `battles/`+`batches/`：plan:arena 落 `<ds>/arena/<分组>/runs/<对>/`、
  // plan:tournament 落 `<ds>/tournament/`。这些根只放宽**实战证据**的收集面
  // （`all: true`），不进建树路径（默认根）——否则 arena 里每局归档的
  // plan.side*.json 会被当成新树重复索引。
  const fac = discovered.find((d) => d.name === "facility-ab-20260918")
  if (fac) {
    const facDir = join(OUTPUT_DIR, fac.name)
    const namedRuns = battleRunDirs(facDir).length
    const allRuns = battleRunDirs(facDir, 5, { all: true }).length
    eq("battleRunDirs 默认根只认 battles/batches（建树路径不变）", namedRuns, 0)
    ok("battleRunDirs all:true 发现 arena-* 一类 run 根", allRuns > namedRuns, `${namedRuns} → ${allRuns} 个 run 目录`)
    const ev = collectBattleEvidence(facDir)
    ok("collectBattleEvidence 收 arena run 归档（①b 实战证据）", ev.size > 0, `${ev.size} 棵挂上证据`)
  }
}

// ── 数据集发现的**不变量**：静默盲区回归闸（2026-10-13）────────────────────
// 现场：`output/offpolicy-reflect-probe-20261011` 的 60 棵树裸放在 `control/run1/`、
// `loop/<模型>/gen<N>/`、`models/<模型>/{control,treatment,negative}/run<N>/` 里，
// **全树没有 `plans/`**。旧发现规则（只有命名探针 + 第二层 `<子>/plans`）判不出来 ⇒
// 侧栏里整个数据集不存在；更糟的是旧索引**连它存在都不知道**，所以「产物比索引新」
// 也永远不成立——产物就在那儿，索引却永远不去重建（静默盲区）。
//
// 现在有三道机械保证，本节逐条断言：
//   ① 内容探针（裸树 ⇒ plans 布局，根锚 = 数据集目录）能发现它；
//   ② 人工裁定表 `datasets.config.json`（exclude + 正面台账）把「有意不索引」写成数据；
//   ③ 探针命中集合必须与正面台账**逐字一致**——多一个/少一个都红，等人工裁定。
{
  const cfg = loadDatasetsConfig()
  ok("datasets.config.json 可读（PlanTreeViewerDatasetsV1）", cfg.version === "PlanTreeViewerDatasetsV1", String(cfg.version))
  eq("exclude 表命中 `l1-*-smoke-*`（glob）", Boolean(matchDatasetRule(cfg.exclude, "l1-9-budget-smoke-20261009")), true)
  eq("exclude 表不误伤已入索引的 mesh-v2-p2-smoke-20260915", matchDatasetRule(cfg.exclude, "mesh-v2-p2-smoke-20260915"), null)
  eq("exclude 表不误伤已入索引的 tournament-smoke-3m", matchDatasetRule(cfg.exclude, "tournament-smoke-3m"), null)
  eq("exclude 表不误伤已入索引的 mulligan-probe-20260913", matchDatasetRule(cfg.exclude, "mulligan-probe-20260913"), null)
  ok("exclude 条目都写了 why（裁定必须留理由）", cfg.exclude.every((x) => typeof x.why === "string" && x.why.length > 0), JSON.stringify(cfg.exclude.map((x) => x.id)))

  const audit = discoveryAudit()
  ok(
    "内容探针命中集合与正面台账逐字一致（多出=新形态产物没人裁定；缺少=目录被删/改名）",
    audit.unexpected.length === 0 && audit.missing.length === 0,
    `unexpected=${JSON.stringify(audit.unexpected)} missing=${JSON.stringify(audit.missing)}`,
  )
  ok("发现审计：内容探针命中非空（本仓确实存在裸树形态的数据集）", audit.contentProbe.length > 0, JSON.stringify(audit.contentProbe))
  ok("发现审计：命名布局数据集未被人工裁定表误伤（数量未塌）", audit.indexed.filter((d) => d.source === "named").length > 20, String(audit.indexed.filter((d) => d.source === "named").length))
  ok("发现审计：exclude 条目都有 why", audit.unreasoned.length === 0, JSON.stringify(audit.unreasoned))
  ok("发现审计：三态互斥且覆盖全部候选（indexed + excluded + unindexed = 顶层目录数）", (() => {
    const n = readdirSync(OUTPUT_DIR, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith("_") && e.name !== "node_modules").length
    return audit.indexed.filter((d) => !d.name.includes("/")).length + audit.excluded.length + audit.unindexed.length === n
  })())

  // 现场回归
  const off = audit.indexed.find((d) => d.name === "offpolicy-reflect-probe-20261011")
  ok("内容探针发现 offpolicy-reflect-probe-20261011（plansRoot = 数据集目录本身）", off?.source === "content" && off?.plansRoot === ".", JSON.stringify(off))
  eq("probeLayout：内容探针形态 ⇒ plans", probeLayout(join(OUTPUT_DIR, "offpolicy-reflect-probe-20261011")), "plans")
  eq("probeLayout：人工排除的目录 ⇒ null", probeLayout(join(OUTPUT_DIR, "tool-audit-scratch")), null)
  eq("probeLayout：嵌套实验根本身 ⇒ null（子目录各自成集）", probeLayout(join(OUTPUT_DIR, "mini-tournament-20260919")), null)
  eq("probeLayout：本来就没有树的目录 ⇒ null", probeLayout(join(OUTPUT_DIR, "docs")), null)

  // 内容探针的两条**成本/正确性闸**
  // ① 体积闸：`hidden-estimate-ab-*` 下的 rl-dataset.*.json 是 600MB、分片 60MB，
  //    JSON.parse 一个要十几秒——探针必须按体积跳过（实测全库探针 34s → 0.65s）。
  // ② 名字闸：run 归档树（plan.side*.json）与逐局 trace（PlanTraceV1）不能被当树。
  const hidden = join(OUTPUT_DIR, "hidden-estimate-ab-v48-20261004", "rl-dataset.main.json")
  if (existsSync(hidden)) ok("体积闸语料仍在（rl-dataset 大文件 >500MB）", statSync(hidden).size > 500 * 1024 * 1024, `${(statSync(hidden).size / 1048576).toFixed(0)} MB`)
  const tracePath = join(OUTPUT_DIR, "offpolicy-reflect-probe-20261011", "loop", "glm-5.3", "batches", "r1", "game-0001", "plan_trace.json")
  if (existsSync(tracePath)) {
    ok("逐局 plan_trace.json 不是树（isPlanDoc=false）", !isPlanDoc(JSON.parse(readFileSync(tracePath, "utf-8"))))
  }
  eq("无名形态文件名解析：plan.c1.json 不产出 label（路径才是分组坐标）", parsePlanName("plan.c1.json").label, null)
  eq("无名形态文件名解析：plan.r1.json 保留 gen", parsePlanName("plan.r1.json").gen, "r1")
  eq("命名形态文件名解析不受影响：single.d0-mirror.s1.json", parsePlanName("single.d0-mirror.s1.json").label, "d0-mirror.s1")
  // `genExplicit`：文件名有没有**自己**带 r<N>（决定能否用目录名补代际）
  eq("plan.r1.json 带显式 r<N>", parsePlanName("plan.r1.json").genExplicit, true)
  eq("plan.c1.json 不带显式 r<N>（缺省 r0）", parsePlanName("plan.c1.json").genExplicit, false)

  // ── 模型轴 = **本代产出模型**（旁档 harness.model 优先），不是 r0 起草者 ─────────
  // 现场（2026-10-13）：`offpolicy-reflect-probe-20261011` 的 60 棵树 `plan.author` 全是
  // `deepseek-flash`（r0 起草者；`plan:reflect` 原样沿用 author、从不改写），于是 5 个
  // 模型的实验在侧栏里塌成 1 个模型。真实产出模型落在 `<out>.harness.json` 的 `model` 键。
  {
    const offDir = join(OUTPUT_DIR, "offpolicy-reflect-probe-20261011")
    // ① 旁档读取：优先 harness.model，缺档回落 plan.author
    const r1 = join(offDir, "loop", "glm-5.3", "gen1", "plan.r1.json")
    eq("readHarnessModel 读到本代产出模型", readHarnessModel(r1), "glm-5.3")
    // r0 走 author 路径（不落 harness 旁档）⇒ 读不到，由调用方回落 `plan.author`
    const r0NoSidecar = join(OUTPUT_DIR, "mulligan-probe-20260913", "plans", "d1.r0.json")
    ok("r0（author 路径）不落 harness 旁档 ⇒ 读不到，回落 plan.author", existsSync(r0NoSidecar) && readHarnessModel(r0NoSidecar) === null, String(readHarnessModel(r0NoSidecar)))
    // ② 扫描器结果：模型轴 5 个模型、各 12 棵；起草者另存 authorModel
    const ds = scanPlans("offpolicy-reflect-probe-20261011", ".")
    eq("模型轴给出 5 个模型（本代产出者）", ds.models.length, 5)
    eq("每个模型各 12 棵（3 代 loop + 3 组 control/treatment/negative 或 9 棵逐模型分桶）", ds.models.every((m) => m.trees === 12), true)
    const t = ds.trees.find((x) => x.relPath.endsWith("loop/glm-5.3/gen2/plan.r2.json"))
    ok("模型 = glm-5.3 而起草者 = deepseek-flash（两个身份都不丢）", t?.model === "glm-5.3" && t?.authorModel === "deepseek-flash", JSON.stringify({ model: t?.model, author: t?.authorModel }))
    // ③ `gen<N>` 目录只承载**代际**：单元里不该再带 genN，三代必须同单元才能算相邻代 diff
    ok("gen<N> 目录折进代际轴（单元 = loop/glm-5.3，不含 genN）", ds.trees.some((x) => x.unit === "loop/glm-5.3"), JSON.stringify([...new Set(ds.trees.map((x) => x.unit))].filter((u) => u.startsWith("loop/")).slice(0, 8)))
    eq("同一单元 loop/glm-5.3 覆盖 r1/r2/r3 三代", ds.trees.filter((x) => x.unit === "loop/glm-5.3").map((x) => x.gen).sort(), ["r1", "r2", "r3"])
    eq("r2 起算出了相邻代变动（r2←r1 / r3←r2）", ds.trees.filter((x) => x.unit === "loop/glm-5.3" && x.changeSummary).length, 2)
    // ④ 代际链不被模型轴切开的**全库不变量**：modelSplits 必须为空
    eq("offpolicy 数据集的代际链未被模型轴切开", modelSplitKeys(ds.trees), [])
    eq("modelSplitKeys 能识别混合形态（合成夹具：同 unit 两模型）", modelSplitKeys([{ unit: "u", layer: "general", label: null, model: "A" }, { unit: "u", layer: "general", label: null, model: "B" }]).length, 1)
    // ⑤ 零波及：全库除本数据集外，`model` 与 `authorModel` 必须一致
    //    （= harness.model 与 plan.author 一致，模型轴改动对既有 52 个数据集逐字节无变化）
    const mfPath2 = join(VIEWER_DIR, "manifest.json")
    if (!existsSync(mfPath2)) {
      ok("模型轴零波及不变量需要 manifest.json（请先跑 build-manifest.mjs）", false)
    } else {
      const mf = JSON.parse(readFileSync(mfPath2, "utf-8"))
      const drifted = []
      for (const d of mf.datasets ?? []) {
        if (d.id === "offpolicy-reflect-probe-20261011") continue
        for (const x of d.trees ?? []) if (x.authorModel && x.authorModel !== x.model) drifted.push(`${d.id} | ${x.relPath} | ${x.model} ≠ ${x.authorModel}`)
      }
      eq("模型轴改动对既有数据集零波及（authorModel === model）", drifted.length, 0)
      const offTrees = (mf.datasets ?? []).find((d) => d.id === "offpolicy-reflect-probe-20261011")?.trees ?? []
      eq("offpolicy 里恰好 48 棵「本代产出者 ≠ 起草者」", offTrees.filter((x) => x.authorModel !== x.model).length, 48)
      ok("树头徽章数据齐备（authorModel 落进 manifest）", offTrees.every((x) => typeof x.authorModel === "string" && x.authorModel), JSON.stringify(offTrees.slice(0, 2).map((x) => [x.model, x.authorModel])))
      // 全库「代际链被模型轴切开」的数据集必须为空（当前语料事实）。
      // 若非空：说明出现了「r0 由 A 起草、r≥1 由 B 反思」的**混合**数据集——那是有意的形态，
      // 但该链的 ⓪ 变更面板会缺席（构建日志已打 ⚠、`manifest.datasets[].modelSplits` 有档）。
      // 此时请按 §6.5 裁定：要么让该链产出模型唯一，要么在本断言处显式登记为已知形态。
      const splitDs = (mf.datasets ?? []).filter((d) => (d.modelSplits ?? []).length > 0).map((d) => `${d.id}(${d.modelSplits.length})`)
      eq("全库没有「代际链被模型轴切开」的数据集（modelSplits 空）", splitDs, [])
    }
  }

  // 命名探针的**双实现一致性**：build-manifest 的 `probeNamedLayout`（同步，建索引用）
  // ↔ serve.mjs 的 `probeRoot`（异步，保鲜判据用；同步遍历会卡住页面）。
  // 两处各自实现是有意的，代价就是要防漂移——这里逐顶层目录比对。
  const topDirs = readdirSync(OUTPUT_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && e.name !== "node_modules")
    .map((e) => e.name)
  const drift = []
  for (const n of topDirs) {
    const a = probeNamedLayout(join(OUTPUT_DIR, n)) ?? null
    const b = (await serveProbeRoot(join(OUTPUT_DIR, n))) ?? null
    if (a !== b) drift.push(`${n}: build=${a} serve=${b}`)
  }
  ok("命名布局探针两处实现逐目录一致（build-manifest ↔ serve）", drift.length === 0, drift.slice(0, 6).join(" | "))
  // serve 的发现面**必须包含**内容探针数据集（它自己不算内容探针，靠索引自述补）——
  // 索引已含 `discovery` 段时才对得上；旧索引下 serve 少一个，此时 indexStale 会要求重建。
  const serveRoots = await serveDatasetRoots()
  const mfPath = join(VIEWER_DIR, "manifest.json")
  if (existsSync(mfPath)) {
    const mf = JSON.parse(readFileSync(mfPath, "utf-8"))
    if (Array.isArray(mf.discovery?.indexed)) {
      const serveIds = serveRoots.map((r) => r.id).sort()
      const auditIds = audit.indexed.map((d) => d.name).sort()
      eq("serve 的发现面与索引自述逐 id 一致（含内容探针数据集）", serveIds, auditIds)
    }
  }
}

// 2026-11 新形态：根锚 run 目录（`arm-<hex>/plan.side*.json` 直接挂在数据集根下）。
// 这一类既没有命名布局目录，内容探针又故意不认 `plan.side*.json`——不专门识别就整集不可见。
{
  const rootsAudit = discoveryAudit()
  const roots = rootsAudit.indexed.filter((d) => d.source === "roots").map((d) => d.name)
  ok(
    "发现审计：根锚 run 目录形态已识别（mixed-batch-*，source=roots）",
    roots.includes("mixed-batch-drift-t38") && roots.includes("mixed-batch-smoke-t38"),
    JSON.stringify(roots),
  )
  eq("probeLayout：根锚 run 目录形态 ⇒ battles", probeLayout(join(OUTPUT_DIR, "mixed-batch-drift-t38")), "battles")
  // 单层手臂名的白名单只认三种形态，其余未知命名仍按原判据跳过（不猜）
  const ds = scanPlans("rule-ablation-a2-20261109", ".")
  ok("内容探针目录仍按 plans 扫描（rule-ablation-a2 收出树）", (ds?.trees?.length ?? 0) > 0, String(ds?.trees?.length ?? 0))
}

// B7-a 环境随机段的结构摘要（纯函数；页面徽章与 ⑦ 章节读它）
{
  const leaf = (id, source, extra = {}) => ({ kind: "leaf", id, leaf: { id, source, ...extra } })
  const doc = {
    version: "GamePlanV1",
    chance: {
      kind: "chance",
      id: "root",
      event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
      branches: [
        { id: "hit", probability: 0.5, continuation: leaf("l1", "terminal", { terminalScoring: { win: 1, loss: -1, draw: 0 } }) },
        { id: "miss", probability: 0.5, continuation: { kind: "decision", id: "d1", candidates: [{ id: "a", continuation: leaf("l2", "llmPrior", { prior: 0.3 }) }] } },
      ],
    },
  }
  const s = chanceSummaryOf(doc)
  eq(
    "chanceSummaryOf：节点/分支/叶子/深度/事件计数",
    [s.nodes, s.chanceNodes, s.decisions, s.branches, s.leaves, s.maxDepth, s.events.join("/")],
    [4, 1, 1, 2, 2, 2, "diceRoll"],
  )
  eq("chanceSummaryOf：叶子来源集合", s.leafSources.join("/"), "llmPrior/terminal")
  eq("chanceSummaryOf：无 chance 段 ⇒ null（老计划逐字节不变）", chanceSummaryOf({ version: "GamePlanV1" }), null)
}

// plans 布局的文件名解析：各轮实验的命名漂移都要吃下
{
  eq("parsePlanName：single.r2", parsePlanName("single.r2.json"), { layer: "single", label: null, gen: "r2", genExplicit: true })
  eq("parsePlanName：single.<对手>.s1", parsePlanName("single.d0-mirror.s1.json"), { layer: "single", label: "d0-mirror.s1", gen: "r0", genExplicit: false })
  eq("parsePlanName：general.0.r0", parsePlanName("general.0.r0.json"), { layer: "general", label: "0", gen: "r0", genExplicit: true })
  eq("parsePlanName：v1.seed…（形态 A/B 命名）", parsePlanName("v1.seed99500010.json"), { layer: "general", label: "v1.seed99500010", gen: "r0", genExplicit: false })
  eq("parsePlanName：非 json 返回 null", parsePlanName("readme.md"), null)
  ok("isPlanDoc：旁档不是树", !isPlanDoc({ planId: "x", version: "GamePlanV1" }))
  ok("isPlanDoc：缺 rules 不是树", !isPlanDoc({ planId: "x", version: "GamePlanV1", opening: {} }))
  ok("isPlanDoc：完整计划是树", isPlanDoc({ planId: "x", version: "GamePlanV1", opening: {}, rules: [] }))
  eq("formBaseOf：剥掉形态后缀", formBaseOf("d0s1-v2"), "d0s1")
  eq("formBaseOf：无后缀原样返回", formBaseOf("r8-d0"), "r8-d0")
}
// parseArm：三种命名风格都要能解析出正确的手臂
{
  // r2/r3 风格：单侧记录，名字里两段手臂，side0=前、side1=后
  eq("parseArm r2：side0 = 前段手臂", parseArm("ds-d0-off-base", 0).arm, "off")
  eq("parseArm r2：side1 = 后段手臂", parseArm("ds-d0-off-base", 1).arm, "base")
  eq("parseArm r2：卡组段", parseArm("ds-d0-on-off", 0).deck, "d0")
  eq("parseArm r2：oncons 是前段手臂", parseArm("ds-d2-oncons-off", 0).arm, "oncons")
  // r3 风格：多一个种子段
  eq("parseArm r3：种子段", parseArm("qw-d0-s2-on-off", 0).seed, "s2")
  eq("parseArm r3：side0 手臂", parseArm("qw-d0-s2-on-off", 0).arm, "on")
  eq("parseArm r3：side1 手臂", parseArm("qw-d0-s2-on-off", 1).arm, "off")
  // r1 风格：`vs` 分隔两侧，手臂与卡组交错，且带 b<N> 前缀
  eq("parseArm r1：side0 手臂", parseArm("b1-on-d0-vs-off-d0", 0).arm, "on")
  eq("parseArm r1：side1 手臂", parseArm("b1-on-d0-vs-off-d0", 1).arm, "off")
  eq("parseArm r1：side1 卡组", parseArm("b1-on-d0-vs-off-d0", 1).deck, "d0")
  eq("parseArm r1：baseline 对手", parseArm("b3-on-d0-vs-baseline", 1).arm, "baseline")
  // 解析不出就返回 null（绝不猜）
  eq("parseArm 未知手臂返回 null", parseArm("weird-name-here", 0).arm, null)
  ok("ARM_ORDER 把控制组排在处理组之前", ARM_ORDER.indexOf("off") < ARM_ORDER.indexOf("on") && ARM_ORDER.indexOf("on") < ARM_ORDER.indexOf("oncons"))
}

// 分享码解码
{
  const shareId = JSON.parse(readFileSync(join(HERE, "..", "..", "..", "assets-manager", "src", "data", "share_id.json"), "utf-8"))
  const deck = decodeDeck("APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA", shareId)
  ok("分享码解码成功", deck !== null)
  eq("分享码解码：3 张角色", deck?.characters.length, 3)
  eq("分享码解码：30 张行动牌", deck?.cards.length, 30)
  eq("分享码解码：解码失败返回 null", decodeDeck("not-a-code", shareId), null)
  const fmt = createFormatters({ "1104": ["重云", "character"], "1407": ["雷电将军", "character"], "1107": ["申鹤", "character"] })
  eq("分享码解码：角色可从名称表还原", deck.characters.map((c) => fmt.idName(c)), ["重云", "雷电将军", "申鹤"])
}

console.log("\n── 冗余模式统计（pattern-stats 桥接 → manifest） ──")

// 徽章阈值函数：覆盖率边界（≥WARN 黄、≥BAD 红、无统计 null）
{
  const s = (rules, covered) => ({ rules, cloneCoveredRules: covered, cloneFamilies: 1, cloneMaxSize: covered })
  eq("cloneCoverageRate：成员数 / 规则总数", cloneCoverageRate(s(10, 4)), 0.4)
  eq("cloneCoverageRate：无统计 → null", cloneCoverageRate(null), null)
  eq("cloneCoverageRate：规则数 0 → null", cloneCoverageRate(s(0, 0)), null)
  eq("cloneBadge：低于黄阈值 → ok", cloneBadge(s(100, 39))?.level, "ok")
  eq("cloneBadge：恰在黄阈值 → warn", cloneBadge(s(100, 40))?.level, "warn")
  eq("cloneBadge：恰在红阈值 → bad", cloneBadge(s(100, 55))?.level, "bad")
  eq("cloneBadge：无统计 → null", cloneBadge(null), null)
  eq("cloneBadge：徽章文案带百分数", cloneBadge(s(100, 42))?.text, "克隆 42%")
  ok("阈值常量与 UI 口径一致（0.4 / 0.55）", CLONE_COVERAGE_WARN === 0.4 && CLONE_COVERAGE_BAD === 0.55)
}

// 六指标摘要：0 值灰显标记 + 增量字段（subsetPairs）缺失时的兼容
{
  const full = {
    rules: 100, crossScopeGroups: 3, crossScopeExtra: 5, crossScopeHoist: 1, subsetPairs: 2,
    cloneFamilies: 4, cloneCoveredRules: 50, cloneMaxSize: 9,
    idSkillDefId: 2, idHasCard: 3, soleTotalGE1: 4, doubleDice: 5,
    mulliganBoilerplate: 6, reasonChars: 700, charsPerRule: 7, reasonShareOfBytes: 0.1,
  }
  const m = statsMetrics(full)
  eq("statsMetrics：六项指标", m.length, 6)
  eq("statsMetrics：指标 id 稳定", m.map((x) => x.id), ["crossScope", "clone", "idRedundancy", "diceGate", "mulligan", "reason"])
  eq("statsMetrics：取值为原始口径值", [m[0].value, m[1].value, m[2].value, m[3].value, m[4].value, m[5].value], [5, 0.5, 5, 9, 6, 700])
  eq("statsMetrics：非零项不灰显", m.filter((x) => x.zero).length, 0)
  const zero = statsMetrics({ ...full, crossScopeExtra: 0, subsetPairs: undefined, cloneFamilies: 0, cloneCoveredRules: 0, idSkillDefId: 0, idHasCard: 0, soleTotalGE1: 0, doubleDice: 0, mulliganBoilerplate: 0 })
  eq("statsMetrics：0 值项标记灰显", zero.filter((x) => x.zero).length, 5)
  eq("statsMetrics：旧产物无 subsetPairs 时不报错", zero[0].text, "0 副本 / 3 组")
  eq("statsMetrics：无统计 → 空列表", statsMetrics(null), [])
}

// 代际 delta：下降标绿（better）、上升标红（worse）、不变 flat
{
  const base = {
    rules: 100, crossScopeGroups: 3, crossScopeExtra: 9, subsetPairs: 4, cloneFamilies: 4, cloneCoveredRules: 60,
    cloneMaxSize: 9, idSkillDefId: 4, idHasCard: 4, soleTotalGE1: 4, doubleDice: 4,
    mulliganBoilerplate: 4, reasonChars: 900, charsPerRule: 9, reasonShareOfBytes: 0.2,
  }
  const cur = { ...base, crossScopeExtra: 5, cloneCoveredRules: 40, idSkillDefId: 2, idHasCard: 2, soleTotalGE1: 1, doubleDice: 1, mulliganBoilerplate: 1, reasonChars: 400 }
  const d = statsDelta(base, cur)
  eq("statsDelta：六项", d.length, 6)
  eq("statsDelta：mulligan 下降 → better", d.find((x) => x.id === "mulligan")?.direction, "better")
  eq("statsDelta：克隆覆盖率文本按百分点", d.find((x) => x.id === "clone")?.text, "60.0% → 40.0%（-20.0pt）")
  eq("statsDelta：reason 下降幅度", d.find((x) => x.id === "reason")?.delta, -500)
  const up = statsDelta(cur, base)
  eq("statsDelta：上升 → worse", up.filter((x) => x.direction === "worse").length, 6)
  const same = statsDelta(base, base)
  eq("statsDelta：不变 → flat", same.filter((x) => x.direction === "flat").length, 6)
  eq("statsDelta：缺一侧统计 → 空", statsDelta(null, cur), [])
}

// 数据集级聚合：合计 + 均值（覆盖率按合计口径，不是各行均值）
{
  const rows = aggregateStats([
    { model: "m", unit: "0", layer: "general", label: null, stats: { rules: 10, crossScopeExtra: 1, subsetPairs: 0, cloneFamilies: 1, cloneCoveredRules: 5, cloneMaxSize: 3, idSkillDefId: 1, idHasCard: 0, soleTotalGE1: 0, doubleDice: 1, mulliganBoilerplate: 0, reasonChars: 100 } },
    { model: "m", unit: "0", layer: "general", label: null, stats: { rules: 30, crossScopeExtra: 3, subsetPairs: 2, cloneFamilies: 2, cloneCoveredRules: 15, cloneMaxSize: 7, idSkillDefId: 0, idHasCard: 2, soleTotalGE1: 4, doubleDice: 0, mulliganBoilerplate: 1, reasonChars: 200 } },
    { model: "m", unit: "0", layer: "single", label: "1", stats: null },
  ])
  eq("aggregateStats：按 (模型,卡组,层) 分组且跳过无统计", rows.length, 1)
  eq("aggregateStats：树数 / 规则合计", [rows[0].trees, rows[0].rules], [2, 40])
  eq("aggregateStats：覆盖率按合计口径", rows[0].cloneCoverageRate, 0.5)
  eq("aggregateStats：字符每规则均值", rows[0].charsPerRule, 7.5)
  eq("aggregateStats：最大克隆家族取组内最大", rows[0].cloneMaxSize, 7)
  eq("aggregateStats：id 冗余 / 骰子闸合计", [rows[0].idRedundancy, rows[0].diceGate], [3, 5])
}

// manifest 合并（纯函数）：每树挂 compact、汇总 ok/failed，坏产物按无统计处理
{
  const manifest = {
    version: "PlanTreeManifestV1",
    datasets: [{ id: "ds", trees: [{ key: "ds|m|v|0|general|undefined|r0" }, { key: "ds|m|v|0|general|undefined|r1" }] }],
  }
  const compact = { rules: 3, cloneCoveredRules: 1, crossScopeExtra: 0, subsetPairs: 0 }
  const doc = {
    version: "PlanTreePatternStatsV1",
    generatedAt: "2026-01-01T00:00:00.000Z",
    source: { computed: 1, reused: 1 },
    trees: { "ds|m|v|0|general|undefined|r0": { compact, mtimeMs: 1, size: 1, relPath: "a.json" } },
  }
  mergeStatsIntoManifest(manifest, doc)
  eq("mergeStatsIntoManifest：命中的树挂 compact", manifest.datasets[0].trees[0].stats, compact)
  eq("mergeStatsIntoManifest：缺统计的树 stats=null", manifest.datasets[0].trees[1].stats, null)
  eq("mergeStatsIntoManifest：汇总 trees / failed / total", [manifest.stats.trees, manifest.stats.failed, manifest.stats.total], [1, 1, 2])
  eq("mergeStatsIntoManifest：部分缺失时 ok=false", manifest.stats.ok, false)
  eq("mergeStatsIntoManifest：增量计数透传", [manifest.stats.computed, manifest.stats.reused], [1, 1])
  const m2 = { datasets: [{ trees: [{ key: "k" }] }] }
  mergeStatsIntoManifest(m2, doc, { error: "gnx 缺失" })
  eq("mergeStatsIntoManifest：桥接失败时 error 透传且 stats=null", [m2.stats.ok, m2.stats.error, m2.datasets[0].trees[0].stats], [false, "gnx 缺失", null])
}

const STATS_PATH = join(VIEWER_DIR, "pattern-stats.json")
{
  const mp = join(VIEWER_DIR, "manifest.json")
  if (!existsSync(mp) || !existsSync(STATS_PATH)) {
    ok("pattern-stats.json 与 manifest.json 存在（请先跑 build-manifest.mjs）", false)
  } else {
    const manifest = JSON.parse(readFileSync(mp, "utf-8"))
    const statsDoc = JSON.parse(readFileSync(STATS_PATH, "utf-8"))
    ok("桥接产物 version", statsDoc.version === "PlanTreePatternStatsV1")
    ok("桥接产物带增量计数（computed/reused）", Number.isInteger(statsDoc.source?.computed) && Number.isInteger(statsDoc.source?.reused))
    ok("桥接产物带判据指纹（sha256 前 12 位）", /^[0-9a-f]{12}$/.test(statsDoc.source?.judgement ?? ""), String(statsDoc.source?.judgement))
    ok("manifest.stats 透传判据指纹", manifest.stats.judgement === statsDoc.source.judgement)

    // ── 发现面自述（§2.4/§6）：索引把「哪些目录被发现了、为什么有的没进来」写成数据 ──
    const disc = manifest.discovery
    ok("manifest.discovery 存在（PlanTreeDiscoveryV1）", disc?.version === "PlanTreeDiscoveryV1", String(disc?.version))
    const dsIdSet = new Set((manifest.datasets ?? []).map((d) => d.id))
    const discNameSet = new Set((disc?.indexed ?? []).map((d) => d.name))
    const extraInDatasets = [...dsIdSet].filter((id) => !discNameSet.has(id))
    const emptyIndexed = (disc?.indexed ?? []).filter((d) => !dsIdSet.has(d.name))
    ok(
      "manifest：建树清单均在发现清单内，未成集项均为空目录（0 棵有效树）",
      Array.isArray(disc?.indexed) &&
        extraInDatasets.length === 0 &&
        emptyIndexed.every((d) => d.layout === "plans" && scanPlans(d.name, d.plansRoot ?? "plans") === null),
      `extra=${JSON.stringify(extraInDatasets)} empty=${JSON.stringify(emptyIndexed.map((d) => d.name))}`,
    )
    ok(
      "manifest.discovery：内容探针台账一致（unexpected / missing 皆空）",
      Array.isArray(disc?.unexpected) && disc.unexpected.length === 0 && (disc.missing ?? []).length === 0,
      JSON.stringify({ unexpected: disc?.unexpected, missing: disc?.missing }),
    )
    ok("manifest.discovery：人工排除项都带 why（裁定留痕）", (disc?.excluded ?? []).length > 0 && disc.excluded.every((x) => x.why), JSON.stringify(disc?.excluded?.map((x) => x.id)))
    ok("manifest.discovery：无形目录也留档（含原因）", (disc?.unindexed ?? []).every((x) => x.reason), JSON.stringify(disc?.unindexed?.slice(0, 3)))
    const offDs = (manifest.datasets ?? []).find((d) => d.id === "offpolicy-reflect-probe-20261011")
    ok("manifest：裸树形态数据集已入索引（60 棵树）", offDs?.trees?.length === 60, String(offDs?.trees?.length))
    ok("manifest：裸树形态的树里没有 plan.side*.json（run 归档不当树）", (offDs?.trees ?? []).every((t) => !/plan\.side\d+\.json$/.test(t.relPath)))
    ok("manifest：裸树形态的单元是相对数据集目录的路径（loop/<模型>/gen<N>）", (offDs?.trees ?? []).some((t) => String(t.unit).startsWith("loop/")))
    ok("manifest：裸树形态数据集带发现来源（content / plansRoot=.）", offDs?.discovery?.contentProbe === true && offDs?.discovery?.plansRoot === ".", JSON.stringify(offDs?.discovery))

    // schema：逐棵树的 entry 形态
    let schemaBad = 0
    const nums = ["rules", "crossScopeGroups", "crossScopeExtra", "crossScopeHoist", "cloneFamilies", "cloneCoveredRules", "cloneMaxSize", "idSkillDefId", "idHasCard", "soleTotalGE1", "doubleDice", "mulliganBoilerplate", "reasonChars"]
    for (const [key, e] of Object.entries(statsDoc.trees ?? {})) {
      if (typeof key !== "string" || typeof e?.relPath !== "string" || typeof e?.mtimeMs !== "number" || typeof e?.size !== "number") { schemaBad++; continue }
      if (e.error) continue
      const c = e.compact
      if (!c || nums.some((k) => typeof c[k] !== "number") || !Array.isArray(c.cloneTop) || !Array.isArray(c.hoistTop)) { schemaBad++; continue }
      if (!Number.isInteger(c.subsetPairs) || !Array.isArray(e.stats?.issues)) { schemaBad++; continue }
      if (c.cloneTop.some((f) => typeof f.size !== "number" || !Array.isArray(f.ruleRefs) || !Array.isArray(f.slots))) schemaBad++
    }
    ok("桥接产物 schema（132 棵树逐条 compact/stats 字段类型）", schemaBad === 0, `bad=${schemaBad}`)

    // manifest 合并一致性：每棵树的 stats 与产物 compact 深等，planId/relPath 对齐
    let merged = 0
    let mismatch = 0
    let missing = 0
    let rulesMismatch = 0
    for (const ds of manifest.datasets) {
      for (const t of ds.trees) {
        const e = statsDoc.trees?.[t.key]
        if (!e) { missing++; continue }
        if (!t.stats) { missing++; continue }
        if (JSON.stringify(t.stats) !== JSON.stringify(e.compact)) mismatch++
        else merged++
        // 口径对账：pattern-stats 的 rules = global + 阶段 + **意图局部**
        // （`intents[].rules` 自 2026-09-20 H8 修复起进池；只算 global+phases 会对
        //   全部 GamePlanV2 树误报，实测 28 棵）
        const expectRules =
          t.summary.counts.rules + t.summary.counts.phaseRules + (t.summary.counts.intentRules ?? 0)
        if (t.stats.rules !== expectRules) rulesMismatch++
        if (e.planId !== t.summary.planId) mismatch++
      }
    }
    ok("manifest 每棵树都有 stats（或桥接失败标记）", missing === 0 || manifest.stats.ok === false, `missing=${missing}`)
    ok("树 stats 与桥接产物 compact 深等（含 planId 对齐）", mismatch === 0, `mismatch=${mismatch}`)
    ok("口径对账：stats.rules = 全局 + 阶段 + 意图局部规则数", rulesMismatch === 0, `mismatch=${rulesMismatch}`)
    ok(`manifest.stats 汇总（${manifest.stats.trees}/${manifest.stats.total} 棵）`, manifest.stats.trees === merged && manifest.stats.ok === (missing === 0))

    // 真实语料上六指标确有产出（信息性 + 一条稳健硬断言）
    let withClone = 0
    let withCross = 0
    let withReason = 0
    let cloneCovered = 0
    let rules = 0
    for (const ds of manifest.datasets) {
      for (const t of ds.trees) {
        if (!t.stats) continue
        if (t.stats.cloneFamilies > 0) withClone++
        if (t.stats.crossScopeGroups > 0) withCross++
        if (t.stats.reasonChars > 0) withReason++
        cloneCovered += t.stats.cloneCoveredRules
        rules += t.stats.rules
      }
    }
    console.log(`    · 真实语料：克隆家族 ${withClone} 棵 / 跨 scope 复制 ${withCross} 棵 / reason ${withReason} 棵 · 克隆覆盖合计 ${cloneCovered}/${rules}（${((cloneCovered / (rules || 1)) * 100).toFixed(1)}%）`)
    ok("冗余统计在真实产物上有产出（克隆家族与 reason 均非空）", withClone > 0 && withReason > 0)

    // 徽章可在真实数据上算出（阈值函数与产物口径联通）
    const sample = manifest.datasets.flatMap((d) => d.trees).find((t) => t.stats && cloneCoverageRate(t.stats) > CLONE_COVERAGE_WARN)
    ok("真实产物中存在触发黄/红徽章的树（阈值函数可用）", Boolean(sample), "")

    // 与 CLI 全语料对账 report.json 的交叉验证（文件存在才跑）：
    // 同一 planId 的树在两侧的六指标必须逐项相同 —— 这是「判据单一来源」的机器证据。
    const cliReportPath = join(AGENT_PKG, "output", "_pattern-stats-report.json")
    if (existsSync(cliReportPath)) {
      const byPlanId = new Map((JSON.parse(readFileSync(cliReportPath, "utf-8")).perTree ?? []).map((p) => [p.planId, p]))
      const fields = ["rules", "crossScopeGroups", "crossScopeExtra", "subsetPairs", "cloneFamilies", "cloneCoveredRules", "cloneMaxSize", "idSkillDefId", "idHasCard", "soleTotalGE1", "doubleDice", "mulliganBoilerplate", "reasonChars"]
      let overlap = 0
      let diff = 0
      for (const ds of manifest.datasets) {
        for (const t of ds.trees) {
          const c = byPlanId.get(t.summary.planId)
          if (!c || !t.stats) continue
          overlap++
          if (fields.some((f) => t.stats[f] !== c[f])) diff++
        }
      }
      ok(`与 CLI 对账产物交叉验证（planId 交集 ${overlap} 棵 · 13 项指标逐项一致）`, diff === 0, `diff=${diff}`)
    } else {
      console.log("    · 跳过 CLI 对账产物交叉验证（output/_pattern-stats-report.json 不存在）")
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 脚本台账（骨架 v3 · option sequences P1/P2）
// 契约：scripts/plan-tree-viewer/script-ledger.contract.md（冻结）
// ═══════════════════════════════════════════════════════════════════════════

const MISSING_EXPORT = Symbol("missing-export")
/** 比率比对容差：口径按 3~4 位小数呈现，允许实现自行取整 */
const ratioNear = (a, b, tol = 5e-4) => typeof a === "number" && Number.isFinite(a) && Math.abs(a - b) <= tol
const round3 = (x) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x)

const STACKED2_DIR = join(OUTPUT_DIR, "option-seq-stacked2-20260930")
const SCRIPT_LEDGER_KEYS = ["scriptLedgerOf", "scriptRatesOf", "scriptEventLabelCn", "scriptPolicyLabelCn", "scriptStepChipsOf", "scriptLedgerWarningsOf"]
const callApi = (name, ...a) => (typeof VIEWER_API[name] === "function" ? VIEWER_API[name](...a) : MISSING_EXPORT)

// 回归锚点（契约 §3，= REPORT.md §3 的表；lead 已独立复现）
const ANCHOR_KEYS = ["entries", "events", "advance", "restart", "exhausted", "stepMiss", "checkpointFailFrozen", "checkpointFailSkip"]
const SCRIPT_ANCHOR_TREES = {
  d0: { entries: 106, events: 201, advance: 2, restart: 12, exhausted: 0, stepMiss: 9, checkpointFailFrozen: 83, checkpointFailSkip: 95, traces: 16 },
  d1: { entries: 83, events: 83, advance: 19, restart: 0, exhausted: 1, stepMiss: 1, checkpointFailFrozen: 62, checkpointFailSkip: 0, traces: 16 },
  d7: { entries: 81, events: 155, advance: 1, restart: 24, exhausted: 0, stepMiss: 5, checkpointFailFrozen: 51, checkpointFailSkip: 74, traces: 16 },
}
const SCRIPT_ANCHOR_ALL = { entries: 270, events: 439, advance: 22, restart: 36, exhausted: 1, stepMiss: 15, checkpointFailFrozen: 196, checkpointFailSkip: 169, traces: 48 }
const anchorPick = (o, keys = ANCHOR_KEYS) => keys.map((k) => o?.[k] ?? 0)

/**
 * 契约 §3 口径的**独立现算**（不复用 exporter，也不复用 viewer）：逐决策点读
 * `entry.script`，`E = Σ|entry.script.events[]|`（缺 `events[]` 时该条目计 1 个事件，
 * 事件类型取条目级 `event`/`policy`）。
 */
function scriptAnchorOfBatch(batchDir) {
  const acc = { traces: 0, entries: 0, events: 0, advance: 0, restart: 0, exhausted: 0, stepMiss: 0, abort: 0, checkpointFail: 0, checkpointFailFrozen: 0, checkpointFailSkip: 0, eventlessEntries: 0, unknownEvents: 0 }
  if (!existsSync(batchDir)) return null
  for (const g of readdirSync(batchDir)) {
    if (!g.startsWith("game-")) continue
    const gameDir = join(batchDir, g)
    for (const f of readdirSync(gameDir)) {
      if (!f.startsWith("plan_trace") || !f.endsWith(".json")) continue
      acc.traces++
      let trace
      try {
        trace = JSON.parse(readFileSync(join(gameDir, f), "utf-8"))
      } catch {
        continue
      }
      for (const e of trace.entries ?? []) {
        const s = e?.script
        if (!s) continue
        acc.entries++
        const evs = Array.isArray(s.events) ? s.events : null
        const list = evs ?? [{ event: s.event, policy: s.policy }]
        if (!evs) acc.eventlessEntries++
        acc.events += list.length
        for (const ev of list) {
          switch (ev?.event) {
            case "advance": acc.advance++; break
            case "restart": acc.restart++; break
            case "exhausted": acc.exhausted++; break
            case "step_miss": acc.stepMiss++; break
            case "abort": acc.abort++; break
            case "checkpoint_fail":
              acc.checkpointFail++
              if (ev.policy === "fallback-to-rules") acc.checkpointFailFrozen++
              else if (ev.policy === "skip-step") acc.checkpointFailSkip++
              break
            default: acc.unknownEvents++
          }
        }
      }
    }
  }
  return acc
}

/** 契约 §2：从 plan 原文现算静态读数（不读 exporter 产物） */
function scriptStaticsOfPlan(planPath) {
  if (!existsSync(planPath)) return null
  const plan = JSON.parse(readFileSync(planPath, "utf-8"))
  const ws = (plan.intents ?? []).filter((i) => i.script)
  let steps = 0
  let diceGateSteps = 0
  let skillTypeSteps = 0
  let pinnedSkillSteps = 0
  let tautologicalSteps = 0
  for (const i of ws) {
    for (const s of i.script.steps ?? []) {
      steps++
      const cps = Array.isArray(s.checkpoint) ? s.checkpoint : []
      if (cps.some((c) => String(c?.field ?? "").startsWith("dice."))) diceGateSteps++
      if (s.then?.skill_type) skillTypeSteps++
      if (s.then?.skill_def_id != null) pinnedSkillSteps++
      if (s.checkpoint === undefined || cps.length === 0) tautologicalSteps++
    }
  }
  return {
    declared: true,
    intents: ws.length,
    steps,
    restartIntents: ws.filter((i) => i.script.after_exhausted === "restart").length,
    diceGateSteps,
    skillTypeSteps,
    pinnedSkillSteps,
    tautologicalSteps,
    restartNoHorizon: ws.filter((i) => i.script.after_exhausted === "restart" && (i.horizon?.max ?? null) == null).map((i) => i.id),
  }
}

console.log("\n── 脚本台账：契约 §5.1 冻结纯函数 ──")
for (const n of SCRIPT_LEDGER_KEYS) {
  ok(`viewer.js 导出冻结纯函数 ${n}`, typeof VIEWER_API[n] === "function", `typeof=${typeof VIEWER_API[n]}`)
}

// scriptLedgerOf：有则返回 compact，无则 null（老树按「无此键」降级，不得按「空」降级）
{
  const compact = { declared: true, intents: 2, steps: 5, entries: 106, events: 201, yieldRate: 0.4577, perIntent: [{ id: "burst_ramp_1104", steps: 2 }] }
  const got = callApi("scriptLedgerOf", { key: "k", scriptLedger: compact })
  ok(
    "scriptLedgerOf：有脚本面的树返回 compact（逐字段等值）",
    got !== MISSING_EXPORT && got !== null && typeof got === "object" && Object.entries(compact).every(([k, v]) => stableStringify(got[k]) === stableStringify(v)),
    `got=${JSON.stringify(got)?.slice(0, 140)}`,
  )
  ok("scriptLedgerOf：无 scriptLedger 的树返回 null", callApi("scriptLedgerOf", { key: "k" }) === null)
  ok("scriptLedgerOf：null / 空树不炸且返回 null", callApi("scriptLedgerOf", null) === null && callApi("scriptLedgerOf", {}) === null)
}

// scriptRatesOf：§3 口径；E === 0 ⇒ 三个比率一律 null（n/a，不是 0）
{
  const zero = callApi("scriptRatesOf", { events: 0, advance: 0, restart: 0, exhausted: 0, stepMiss: 0, abort: 0, checkpointFail: 0, checkpointFailFrozen: 0, checkpointFailSkip: 0 })
  ok("scriptRatesOf：events=0 ⇒ yieldRate 为 null（n/a，不是 0）", zero !== MISSING_EXPORT && zero?.yieldRate === null, JSON.stringify(zero))
  ok("scriptRatesOf：events=0 ⇒ advanceRestartRate 为 null", zero !== MISSING_EXPORT && zero?.advanceRestartRate === null)
  ok("scriptRatesOf：events=0 ⇒ stepMissRate 为 null", zero !== MISSING_EXPORT && zero?.stepMissRate === null)
  const empty = callApi("scriptRatesOf", {})
  ok("scriptRatesOf：空 eventTotals ⇒ 三个比率全为 null", empty !== MISSING_EXPORT && empty?.yieldRate === null && empty?.advanceRestartRate === null && empty?.stepMissRate === null, JSON.stringify(empty))

  // d0 单树（契约 §2 示例的读数）
  const d0 = { events: 201, advance: 2, restart: 12, exhausted: 0, stepMiss: 9, abort: 0, checkpointFail: 178, checkpointFailFrozen: 83, checkpointFailSkip: 95 }
  const r = callApi("scriptRatesOf", d0)
  ok("scriptRatesOf：yieldRate = (stepMiss + cpf-frozen) / E（d0 = 92/201 ≈ 0.4577）", ratioNear(r?.yieldRate, 92 / 201), String(r?.yieldRate))
  ok("scriptRatesOf：advanceRestartRate = (advance + restart) / E（d0 = 14/201 ≈ 0.0697）", ratioNear(r?.advanceRestartRate, 14 / 201), String(r?.advanceRestartRate))
  ok("scriptRatesOf：stepMissRate = stepMiss / E（d0 = 9/201 ≈ 0.0448）", ratioNear(r?.stepMissRate, 9 / 201), String(r?.stepMissRate))

  // skip-step 是设计内滑动 ⇒ 绝不进让位分子（用纯 skip 输入钉死，四种取 E 的实现都同解）
  const skipOnly = { events: 100, advance: 0, restart: 0, exhausted: 0, stepMiss: 0, abort: 0, checkpointFail: 100, checkpointFailFrozen: 0, checkpointFailSkip: 100 }
  const frozenOnly = { events: 100, advance: 0, restart: 0, exhausted: 0, stepMiss: 0, abort: 0, checkpointFail: 100, checkpointFailFrozen: 100, checkpointFailSkip: 0 }
  ok("scriptRatesOf：纯 skip-step ⇒ yieldRate = 0（滑动不计让位）", callApi("scriptRatesOf", skipOnly)?.yieldRate === 0, String(callApi("scriptRatesOf", skipOnly)?.yieldRate))
  ok("scriptRatesOf：纯 fallback-to-rules ⇒ yieldRate = 1", callApi("scriptRatesOf", frozenOnly)?.yieldRate === 1, String(callApi("scriptRatesOf", frozenOnly)?.yieldRate))
  const exhaustedOnly = callApi("scriptRatesOf", { events: 7, advance: 0, restart: 0, exhausted: 7, stepMiss: 0, abort: 0, checkpointFail: 0, checkpointFailFrozen: 0, checkpointFailSkip: 0 })
  eq("scriptRatesOf：exhausted 不进三个比率的分子", [exhaustedOnly?.yieldRate, exhaustedOnly?.advanceRestartRate, exhaustedOnly?.stepMissRate], [0, 0, 0])
}

// scriptEventLabelCn：trace 事件词表（game-plan-v2.ts ScriptEventV2）的人话标签
{
  const LABELS = { advance: "推进", restart: "循环复位", checkpoint_fail: "门槛未过", step_miss: "步零命中", abort: "脚本作废", exhausted: "脚本耗尽" }
  for (const [ev, label] of Object.entries(LABELS)) eq(`scriptEventLabelCn("${ev}")`, callApi("scriptEventLabelCn", ev), label)
}

// scriptPolicyLabelCn：两个 checkpoint 策略 + 两个 step-miss 策略
{
  const LABELS = { "fallback-to-rules": "交回规则链（游标冻结）", "skip-step": "同拍滑到下一步", abort: "作废本激活", "next-step": "跳过当前步" }
  for (const [p, label] of Object.entries(LABELS)) eq(`scriptPolicyLabelCn("${p}")`, callApi("scriptPolicyLabelCn", p), label)
}

// scriptStepChipsOf：纯展示描述符（无 DOM）；骰闸 / 恒真 / pinned / skill_type 四类必须可分
{
  const diceStep = { id: "charge_cryo", checkpoint: [{ field: "dice.cryo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, on_step_miss: "fallback-to-rules", on_checkpoint_fail: "fallback-to-rules" }
  const skillTypeStep = { id: "burst_payoff", checkpoint: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }], then: { action_case: "useSkill", skill_type: "burst" }, on_step_miss: "fallback-to-rules", on_checkpoint_fail: "skip-step" }
  const pinnedStep = { id: "pinned", checkpoint: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "useSkill", skill_def_id: 11043 }, on_step_miss: "abort", on_checkpoint_fail: "abort" }
  const tautStep = { id: "taut", then: { action_case: "playCard", card_def_id: 323004 } } // checkpoint 省略 ⇒ 恒真
  const tautEmptyStep = { id: "taut2", checkpoint: [], then: { action_case: "declareEnd" } }

  const chips = (step, opts) => (opts === undefined ? callApi("scriptStepChipsOf", step) : callApi("scriptStepChipsOf", step, opts))
  const blob = (c) => (Array.isArray(c) ? c.map((x) => `${x?.kind ?? ""} ${x?.cls ?? ""} ${x?.text ?? ""} ${x?.title ?? ""}`).join(" ").toLowerCase() : "")
  const chipsOk = (c) => Array.isArray(c) && c.length > 0 && c.every((x) => typeof x?.kind === "string" && x.kind && typeof x?.text === "string" && x.text && typeof x?.cls === "string")

  const diceChips = chips(diceStep)
  ok("scriptStepChipsOf：返回非空描述符数组，且每项 kind/text/cls 齐备", chipsOk(diceChips), JSON.stringify(diceChips)?.slice(0, 160))
  ok("scriptStepChipsOf：骰费可用性闸（dice.<元素>+omni）单独成类", /dice|骰/.test(blob(diceChips)), blob(diceChips).slice(0, 120))
  ok("scriptStepChipsOf：checkpoint 省略 ⇒ 恒真类", /taut|恒真/.test(blob(chips(tautStep))), blob(chips(tautStep)).slice(0, 120))
  ok("scriptStepChipsOf：checkpoint 为空数组 ⇒ 恒真类", /taut|恒真/.test(blob(chips(tautEmptyStep))), blob(chips(tautEmptyStep)).slice(0, 120))
  // THEN 面：opts.then 打开后才追加 THEN chip；pinned / skill_type 的分类看它带的原始 then
  const thenBlob = (step) => blob(chips(step, { then: true }))
  ok("scriptStepChipsOf：then.skill_def_id ⇒ THEN chip 标出 pinned defId（re-pinning 信号）", /skill_def_id/.test(thenBlob(pinnedStep)) && !/skill_type/.test(thenBlob(pinnedStep)), thenBlob(pinnedStep).slice(0, 160))
  ok("scriptStepChipsOf：then.skill_type ⇒ THEN chip 标出 skill_type（不再 pin 具体技能）", /skill_type/.test(thenBlob(skillTypeStep)) && !/skill_def_id/.test(thenBlob(skillTypeStep)), thenBlob(skillTypeStep).slice(0, 160))
  ok("scriptStepChipsOf：opts 可省略（与传空 opts 同形）", chipsOk(diceChips) && stableStringify(chips(diceStep, {})) === stableStringify(diceChips))
  // policy 面：opts.policy 的 chip 文本必须复用 scriptPolicyLabelCn（两个冻结函数联动，不得各写一份人话）
  {
    const pol = chips(skillTypeStep, { policy: true })
    const polText = Array.isArray(pol) ? pol.map((c) => c?.text ?? "").join(" | ") : ""
    ok(
      "scriptStepChipsOf：opts.policy 的策略文案 = scriptPolicyLabelCn（冻结函数联动）",
      polText.includes(`零命中→${callApi("scriptPolicyLabelCn", "fallback-to-rules")}`) && polText.includes(`门槛未过→${callApi("scriptPolicyLabelCn", "skip-step")}`),
      polText.slice(0, 160),
    )
  }
}

// scriptStepEventTextOf：逐步命中表「事件」列的读数（§2 的 stepRows[].events 是 **camelCase**，
// 事件词表是 snake_case —— 两边必须等价）。2026-10-01 的渲染 bug：查表用 snake_case ⇒
// step_miss / checkpoint_fail 恒读 0 被吞掉，d0 `charge_cryo` 的「门槛未过 83」画成「—」，
// 正好抹掉骨架 v3 的核心证据。这条函数不在 §5.1 冻结名单里，但同属导出的纯函数。
{
  ok("viewer.js 导出 scriptStepEventTextOf（逐步表事件列读数）", typeof VIEWER_API.scriptStepEventTextOf === "function", `typeof=${typeof VIEWER_API.scriptStepEventTextOf}`)
  const camel = callApi("scriptStepEventTextOf", { advance: 2, stepMiss: 9, checkpointFail: 95, abort: 0 })
  eq("scriptStepEventTextOf：camelCase（§2）与 snake_case（trace 词表）等价", camel, callApi("scriptStepEventTextOf", { advance: 2, step_miss: 9, checkpoint_fail: 95, abort: 0 }))
  eq("scriptStepEventTextOf：camelCase 读数", camel, "推进 2 · 步零命中 9 · 门槛未过 95")
  eq("scriptStepEventTextOf：snake_case 读数", callApi("scriptStepEventTextOf", { advance: 1, step_miss: 2, checkpoint_fail: 3, abort: 4 }), "推进 1 · 步零命中 2 · 门槛未过 3 · 脚本作废 4")
  eq("scriptStepEventTextOf：checkpointFail 单独非零 ⇒ 门槛未过（最小回归）", callApi("scriptStepEventTextOf", { advance: 0, stepMiss: 0, checkpointFail: 83, abort: 0 }), "门槛未过 83")
  eq(
    "scriptStepEventTextOf：全零 / {} / null ⇒ —（缺数据 ≠ 0）",
    [callApi("scriptStepEventTextOf", { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0 }), callApi("scriptStepEventTextOf", {}), callApi("scriptStepEventTextOf", null)],
    ["—", "—", "—"],
  )
}

// scriptLedgerWarningsOf：静态告警（契约 §5 的四个 code）
{
  const row = (over = {}) => ({ step: 0, id: "s", ruleRef: "intent:i:script:0", hits: 0, thenMiss: 1, availability: 1, previewFiltered: 0, disabled: 0, constraint: 0, tautologicalCheckpoint: false, hasDiceGate: false, thenKind: "skill_type", events: { advance: 0, stepMiss: 1, checkpointFail: 0, abort: 0 }, ...over })
  const ledger = (over = {}, perIntent = []) => ({ declared: true, intents: 1, steps: 1, restartIntents: 0, diceGateSteps: 0, skillTypeSteps: 1, pinnedSkillSteps: 0, tautologicalSteps: 0, restartNoHorizon: [], ...over, perIntent })
  const codesOf = (intent, led) => {
    const w = callApi("scriptLedgerWarningsOf", intent, led)
    if (w === MISSING_EXPORT) return null
    return Array.isArray(w) ? w.map((x) => x?.code) : null
  }
  const cleanStep = { id: "s", checkpoint: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "useSkill", skill_type: "normal" }, on_step_miss: "fallback-to-rules", on_checkpoint_fail: "fallback-to-rules" }
  const diceStep = { id: "s", checkpoint: [{ field: "dice.cryo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, on_step_miss: "fallback-to-rules", on_checkpoint_fail: "fallback-to-rules" }
  const pinnedStep = { id: "s", checkpoint: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "useSkill", skill_def_id: 11043 }, on_step_miss: "abort", on_checkpoint_fail: "abort" }
  const tautStep = { id: "s", then: { action_case: "declareEnd" } }

  const iRestart = { id: "i1", horizon: { min: 1 }, script: { steps: [cleanStep], after_exhausted: "restart" } }
  const iPinned = { id: "i2", horizon: { min: 1, max: 3 }, script: { steps: [pinnedStep] } }
  const iDice = { id: "i3", horizon: { min: 1, max: 3 }, script: { steps: [diceStep] } }
  const iTaut = { id: "i4", horizon: { min: 1, max: 3 }, script: { steps: [tautStep] } }
  const iClean = { id: "i5", horizon: { min: 1, max: 3 }, script: { steps: [cleanStep] } }
  const iRestartFinite = { id: "i6", horizon: { min: 1, max: 4 }, script: { steps: [cleanStep], after_exhausted: "restart" } }

  ok("scriptLedgerWarningsOf：restart 且 horizon.max 缺失 ⇒ restart-no-horizon", (codesOf(iRestart, ledger({ restartNoHorizon: ["i1"] }, [{ id: "i1", steps: 1, stepRows: [row()] }])) ?? []).includes("restart-no-horizon"))
  ok("scriptLedgerWarningsOf：restart 但 horizon.max 有界 ⇒ 不报 restart-no-horizon", !(codesOf(iRestartFinite, ledger({}, [{ id: "i6", steps: 1, stepRows: [row()] }])) ?? []).includes("restart-no-horizon"))
  ok("scriptLedgerWarningsOf：then.skill_def_id ⇒ pinned-skill（re-pinning 信号）", (codesOf(iPinned, ledger({ pinnedSkillSteps: 1 }, [{ id: "i2", steps: 1, stepRows: [row({ thenKind: "skill_def_id" })] }])) ?? []).includes("pinned-skill"))
  ok("scriptLedgerWarningsOf：dice.<元素>+omni 闸 ⇒ dice-gate", (codesOf(iDice, ledger({ diceGateSteps: 1 }, [{ id: "i3", steps: 1, stepRows: [row({ hasDiceGate: true })] }])) ?? []).includes("dice-gate"))
  ok("scriptLedgerWarningsOf：checkpoint 恒真 ⇒ tautological-checkpoint", (codesOf(iTaut, ledger({ tautologicalSteps: 1 }, [{ id: "i4", steps: 1, stepRows: [row({ tautologicalCheckpoint: true })] }])) ?? []).includes("tautological-checkpoint"))
  ok("scriptLedgerWarningsOf：干净意图无告警", JSON.stringify(codesOf(iClean, ledger({}, [{ id: "i5", steps: 1, stepRows: [row()] }]))) === "[]")
  {
    const w = callApi("scriptLedgerWarningsOf", iDice, ledger({ diceGateSteps: 1 }, [{ id: "i3", steps: 1, stepRows: [row({ hasDiceGate: true })] }]))
    ok("scriptLedgerWarningsOf：每项形如 { code, level, text }", w !== MISSING_EXPORT && Array.isArray(w) && w.every((x) => typeof x?.code === "string" && typeof x?.level === "string" && typeof x?.text === "string" && x.text), JSON.stringify(w)?.slice(0, 160))
  }
}

console.log("\n── 脚本台账：回归锚点（契约 §3 口径现算 · REPORT §3）──")
{
  if (!existsSync(STACKED2_DIR)) {
    ok("脚本台账锚点：产物目录 output/option-seq-stacked2-20260930 存在", false, "目录缺失 ⇒ REPORT §3 的锚点无法复现")
  } else {
    const computed = {}
    for (const stem of Object.keys(SCRIPT_ANCHOR_TREES)) {
      const acc = scriptAnchorOfBatch(join(STACKED2_DIR, "batches", stem))
      computed[stem] = acc
      ok(`锚点 ${stem}：plan_trace*.json 齐备（${SCRIPT_ANCHOR_TREES[stem].traces} 份）`, acc?.traces === SCRIPT_ANCHOR_TREES[stem].traces, `traces=${acc?.traces}`)
      eq(`锚点 ${stem}：entries/events/advance/restart/exhausted/stepMiss/cpf-frozen/cpf-skip`, anchorPick(acc), anchorPick(SCRIPT_ANCHOR_TREES[stem]))
      ok(`锚点 ${stem}：events = Σ 六个事件桶（口径自洽）`, acc.events === acc.advance + acc.restart + acc.exhausted + acc.stepMiss + acc.abort + acc.checkpointFail, `events=${acc.events}`)
    }
    const all = { traces: 0 }
    for (const k of ANCHOR_KEYS) all[k] = Object.values(computed).reduce((a, x) => a + (x?.[k] ?? 0), 0)
    all.traces = Object.values(computed).reduce((a, x) => a + (x?.traces ?? 0), 0)
    all.checkpointFail = Object.values(computed).reduce((a, x) => a + (x?.checkpointFail ?? 0), 0)
    all.eventlessEntries = Object.values(computed).reduce((a, x) => a + (x?.eventlessEntries ?? 0), 0)
    all.unknownEvents = Object.values(computed).reduce((a, x) => a + (x?.unknownEvents ?? 0), 0)
    eq("锚点全批：entries/events/advance/restart/exhausted/stepMiss/cpf-frozen/cpf-skip", anchorPick(all), anchorPick(SCRIPT_ANCHOR_ALL))
    ok("锚点全批：traces = 48（三棵树 × 8 局 × 2 侧）", all.traces === SCRIPT_ANCHOR_ALL.traces, `traces=${all.traces}`)
    ok("锚点全批：事件词表内（无未知事件类型）", all.unknownEvents === 0, `unknown=${all.unknownEvents}`)
    eq("锚点全批：checkpointFail = frozen + skip", all.checkpointFail, all.checkpointFailFrozen + all.checkpointFailSkip)

    // §3 三个比率（REPORT 呈现到 1 位小数 ⇒ 3 位小数量级）
    const E = all.events
    const yieldRate = (all.stepMiss + all.checkpointFailFrozen) / E
    const advanceRestartRate = (all.advance + all.restart) / E
    const stepMissRate = all.stepMiss / E
    eq("锚点全批：让位总量% = (stepMiss + cpf-frozen) / E = 0.481", round3(yieldRate), 0.481)
    eq("锚点全批：推进量% = (advance + restart) / E = 0.132", round3(advanceRestartRate), 0.132)
    eq("锚点全批：stepMiss% = stepMiss / E = 0.034", round3(stepMissRate), 0.034)
    console.log(`    · REPORT §3 现算：entries ${all.entries} · events ${all.events} · 让位 ${round3(yieldRate)} · 推进 ${round3(advanceRestartRate)} · step_miss ${round3(stepMissRate)}（cpf-frozen ${all.checkpointFailFrozen} / cpf-skip ${all.checkpointFailSkip}）`)
    // 「缺 events[] 时按单事件计 1」不是理论分支：本批 101/270 条目只有条目级 event(+policy)。
    // d1 整棵树（83 条目）都没有 events[]，它的 62 次 cpf-frozen 全靠这条回退口径算出来。
    ok(`锚点全批：缺 events[] 的条目按「单事件 + 条目级 event/policy」计 1（本批 ${all.eventlessEntries} 条，分支被真实语料覆盖）`, all.eventlessEntries > 0)
    eq("锚点 d1：全部条目缺 events[]（回退口径独木撑起该树 83 events）", computed.d1?.eventlessEntries, computed.d1?.entries)

    // 纯函数的比率与独立现算互相对账（判据单一来源）
    const cross = callApi("scriptRatesOf", { events: E, advance: all.advance, restart: all.restart, exhausted: all.exhausted, stepMiss: all.stepMiss, abort: all.abort, checkpointFail: all.checkpointFail, checkpointFailFrozen: all.checkpointFailFrozen, checkpointFailSkip: all.checkpointFailSkip })
    ok("scriptRatesOf 与独立现算的锚点比率一致（全批）", cross !== MISSING_EXPORT && ratioNear(cross?.yieldRate, yieldRate) && ratioNear(cross?.advanceRestartRate, advanceRestartRate) && ratioNear(cross?.stepMissRate, stepMissRate), JSON.stringify(cross))
  }
}

console.log("\n── 脚本台账：数据面（script-ledger.json × manifest）──")

/**
 * 数据面对账（契约 §1/§2/§4）。`rootDir` = 索引根，`viewerDir` = 其 `_viewer/`。
 * 产物缺失 ⇒ **显式 SKIP**（不静默算过）：主产物在全量重建期间会短暂缺失。
 */
function checkScriptLedgerDataPlane(label, rootDir, viewerDir) {
  const manifestPath = join(viewerDir, "manifest.json")
  const ledgerPath = join(viewerDir, "script-ledger.json")
  if (!existsSync(ledgerPath)) {
    console.log(`    · SKIP ${label}：${ledgerPath} 不存在 —— 数据面断言（版本 / 判据指纹 / stacked2 三棵树锚点 / manifest 合并 / 无脚本面不写键）本次**未执行**；`)
    console.log("      该文件由 script-ledger-export.ts 经 build-manifest.mjs 产出（索引重建期间短暂缺失属正常），落地后重跑本 smoke 即自动生效。")
    return
  }
  if (!existsSync(manifestPath)) {
    ok(`${label}：manifest.json 存在`, false, `缺少 ${manifestPath}`)
    return
  }
  {
    const doc = JSON.parse(readFileSync(ledgerPath, "utf-8"))
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"))
    ok(`[${label}] script-ledger.json version = PlanTreeScriptLedgerV1`, doc.version === "PlanTreeScriptLedgerV1", String(doc.version))
    ok(`[${label}] 带 source.judgement（sha256 前 12 位）`, /^[0-9a-f]{12}$/.test(doc.source?.judgement ?? ""), String(doc.source?.judgement))
    ok(`[${label}] 带 source.root / computed / skipped 计数`, typeof doc.source?.root === "string" && Number.isInteger(doc.source?.computed) && Number.isInteger(doc.source?.skipped), JSON.stringify(doc.source)?.slice(0, 200))
    // §4：manifest.scriptLedger 是索引侧的桥接自述，判据指纹必须与产物一致
    ok(
      `[${label}] manifest.scriptLedger 桥接自述与产物一致（ok / judgement）`,
      Boolean(manifest.scriptLedger) && manifest.scriptLedger.ok === true && manifest.scriptLedger.judgement === doc.source?.judgement,
      JSON.stringify(manifest.scriptLedger)?.slice(0, 200),
    )

    const byKey = new Map()
    for (const ds of manifest.datasets ?? []) for (const t of ds.trees ?? []) byKey.set(t.key, t)

    let docTrees = 0
    let orphan = 0
    let missingKey = 0
    let mismatch = 0
    let withCompact = 0
    const bad = []
    for (const [key, e] of Object.entries(doc.trees ?? {})) {
      docTrees++
      const t = byKey.get(key)
      if (!t) {
        orphan++
        if (bad.length < 3) bad.push(`${key}: manifest 无此树`)
        continue
      }
      if (e.error || !e.compact) continue
      withCompact++
      if (!t.scriptLedger) {
        missingKey++
        if (bad.length < 3) bad.push(`${key}: manifest 缺 scriptLedger`)
        continue
      }
      if (stableStringify(t.scriptLedger) !== stableStringify(e.compact)) {
        mismatch++
        if (bad.length < 3) bad.push(`${key}: manifest 与产物 compact 不一致`)
      }
    }
    ok(`[${label}] 产物每棵树都能在 manifest 找到并逐字合并（${docTrees} 棵 / ${withCompact} 棵带 compact）`, docTrees > 0 && orphan === 0 && missingKey === 0 && mismatch === 0, `orphan=${orphan} missingKey=${missingKey} mismatch=${mismatch} ${bad.join(" | ")}`)

    // 无脚本面的树**不写** scriptLedger 键（读侧按「无此键」降级，不得按「空 = 无脚本」降级）
    let leaked = 0
    for (const [key, t] of byKey) {
      const e = doc.trees?.[key]
      const hasScript = Boolean(e && !e.error && e.compact?.declared)
      if (!hasScript && t.scriptLedger != null) {
        leaked++
        if (bad.length < 4) bad.push(`${key}: 无脚本面却写了 scriptLedger`)
      }
    }
    ok(`[${label}] 无脚本面的树不写 scriptLedger 键`, leaked === 0, `leaked=${leaked} ${bad.join(" | ")}`)

    // 索引侧静态计数（summary.counts.scriptSteps：0 = 确定无脚本面；缺键 = 旧索引不知道）
    // 与「scriptLedger 键的存在性」必须一致 —— 这是上面那条契约的机器证据。
    if (manifest.scriptLedger?.ok === false) {
      console.log("    · 跳过 counts.scriptSteps 交叉核对（manifest.scriptLedger.ok=false：桥接失败 ⇒ 全部树无键属预期）")
    } else {
      let staticMismatch = 0
      let staticChecked = 0
      for (const [key, t] of byKey) {
        const n = t.summary?.counts?.scriptSteps
        if (typeof n !== "number") continue
        staticChecked++
        const hasKey = t.scriptLedger != null
        if (n > 0 !== hasKey) {
          staticMismatch++
          if (bad.length < 4) bad.push(`${key}: counts.scriptSteps=${n} 但 scriptLedger ${hasKey ? "有" : "无"}`)
        }
      }
      ok(`[${label}] summary.counts.scriptSteps 与 scriptLedger 键存在性一致（${staticChecked} 棵）`, staticMismatch === 0, `mismatch=${staticMismatch} ${bad.join(" | ")}`)
    }

    // stacked2 的三棵树：compact 必须与 trace 现算的锚点一致 + 静态读数与 plan 原文一致
    const compacts = []
    const compactByStem = {}
    for (const [stem, expectAnchor] of Object.entries(SCRIPT_ANCHOR_TREES)) {
      const hit = Object.entries(doc.trees ?? {}).find(([, e]) => new RegExp(`option-seq-stacked2-20260930/plans/${stem}\\.json$`).test(e?.relPath ?? ""))
      if (!hit) {
        ok(`[${label}] script-ledger.json 收录 stacked2/${stem}`, false, "未找到该树的产物条目")
        continue
      }
      const [key, entry] = hit
      const c = entry.compact
      if (!c) {
        ok(`[${label}] stacked2/${stem} compact 存在`, false, `error=${entry.error ?? ""}`)
        continue
      }
      compacts.push(c)
      compactByStem[stem] = c
      eq(`[${label}] stacked2/${stem}：compact.entries/events/事件桶 = trace 现算锚点`, [c.entries ?? 0, c.events ?? 0, c.eventTotals?.advance ?? 0, c.eventTotals?.restart ?? 0, c.eventTotals?.exhausted ?? 0, c.eventTotals?.stepMiss ?? 0, c.eventTotals?.checkpointFailFrozen ?? 0, c.eventTotals?.checkpointFailSkip ?? 0], anchorPick(expectAnchor))
      const statics = scriptStaticsOfPlan(join(rootDir, entry.relPath))
      ok(
        `[${label}] stacked2/${stem}：静态读数（intents/steps/restart/dice-gate/skill_type/pinned/恒真）与 plan 原文一致`,
        Boolean(statics) && ["declared", "intents", "steps", "restartIntents", "diceGateSteps", "skillTypeSteps", "pinnedSkillSteps", "tautologicalSteps"].every((k) => stableStringify(c[k]) === stableStringify(statics[k])) && stableStringify(c.restartNoHorizon ?? []) === stableStringify(statics.restartNoHorizon),
        JSON.stringify({ compact: { declared: c.declared, intents: c.intents, steps: c.steps, restartIntents: c.restartIntents, diceGateSteps: c.diceGateSteps, skillTypeSteps: c.skillTypeSteps, pinnedSkillSteps: c.pinnedSkillSteps, tautologicalSteps: c.tautologicalSteps, restartNoHorizon: c.restartNoHorizon }, statics }),
      )
      ok(`[${label}] stacked2/${stem}：manifest 树 ${key.slice(0, 40)}… 的 scriptLedger 与产物一致`, (() => { const t = byKey.get(key); return Boolean(t?.scriptLedger) && stableStringify(t.scriptLedger) === stableStringify(c) })(), key)
    }
    // 逐步命中表「事件」列：真实产物上 §2 的 camelCase 桶必须能读出来
    // （d0 step0 = advance 2 + step_miss 9 + checkpoint_fail 95；step1 = checkpoint_fail 83
    //  —— 后者正是渲染 bug 现场：曾整格画成「—」）
    if (typeof VIEWER_API.scriptStepEventTextOf === "function" && compactByStem.d0) {
      const byStepId = new Map()
      for (const pi of compactByStem.d0.perIntent ?? []) for (const r of pi.stepRows ?? []) byStepId.set(r.id, callApi("scriptStepEventTextOf", r.events))
      eq(`[${label}] 真实产物 d0/burst_payoff：stepRows[0].events → 事件列读数`, byStepId.get("burst_payoff"), "推进 2 · 步零命中 9 · 门槛未过 95")
      eq(`[${label}] 真实产物 d0/charge_cryo：stepRows[1].events → 门槛未过 83（渲染 bug 最小回归）`, byStepId.get("charge_cryo"), "门槛未过 83")
      eq(`[${label}] 真实产物 d0/apply_cryo：零事件步 → —（缺数据 ≠ 0）`, byStepId.get("apply_cryo"), "—")
    }

    if (compacts.length === 3) {
      const sum = (pick) => compacts.reduce((a, c) => a + (pick(c) ?? 0), 0)
      const E = sum((c) => c.events)
      const yieldRate = (sum((c) => c.eventTotals?.stepMiss) + sum((c) => c.eventTotals?.checkpointFailFrozen)) / (E || 1)
      const arRate = (sum((c) => c.eventTotals?.advance) + sum((c) => c.eventTotals?.restart)) / (E || 1)
      const smRate = sum((c) => c.eventTotals?.stepMiss) / (E || 1)
      eq(`[${label}] stacked2 全批（compact 求和）：events = 439`, E, SCRIPT_ANCHOR_ALL.events)
      eq(`[${label}] stacked2 全批（compact 求和）：让位% = 0.481`, round3(yieldRate), 0.481)
      eq(`[${label}] stacked2 全批（compact 求和）：推进% = 0.132`, round3(arRate), 0.132)
      eq(`[${label}] stacked2 全批（compact 求和）：stepMiss% = 0.034`, round3(smRate), 0.034)
    } else {
      ok(`[${label}] stacked2 三棵树的 compact 齐备（全批求和口径可对账）`, false, `compacts=${compacts.length}`)
    }
  }
}

checkScriptLedgerDataPlane("主产物", OUTPUT_DIR, VIEWER_DIR)
// dev 夹具：lead 用**真实 stacked2 数据集**建的隔离索引（3 棵树 + 桥接产物），
// 主产物全量重建期间/之后都可用它做快速回归。缺失只 SKIP，不算失败。
checkScriptLedgerDataPlane("dev 夹具", join(OUTPUT_DIR, "_viewer-dev"), join(OUTPUT_DIR, "_viewer-dev", "_viewer"))

console.log("\n── L1 批次键覆盖（2026-10-09/10）──")
{
  // 真实夹具（L1 集成批次）：base / budget / r1 三条臂 + 反思产物
  const L1_DS = join(OUTPUT_DIR, "l1-integration-battles-20261010")
  const L1_BASE = join(L1_DS, "batches", "base", "plan.side0.json")
  const L1_BUDGET = join(L1_DS, "batches", "budget", "plan.side0.json")
  const L1_R1 = join(L1_DS, "batches", "r1", "plan.side0.json")

  // ── ④ 新字段词表（人话渲染）：全部必须被 FIELD_RULES 认领 ──
  const fmtL1 = createFormatters(JSON.parse(readFileSync(join(VIEWER_DIR, "names.json"), "utf-8")).names)
  const fieldCases = [
    ["self.canAfford.11042.withinTunings.2", "调和"],
    ["dice.canReach.pyroOmni.withinTunings.3", "调和"],
    ["self.cardPlayedThisGame.332006", "本局"],
    ["self.tuningsThisGame", "调和"],
    ["opp.cardPlayedThisGame.332006", "对手本局"],
    ["self.diceSpentThisTurn", "本回合已花骰数"],
    ["opp.threat.maxDamageWithinActions.1", "1 个动作"],
    ["opp.threat.maxDamageWithinActions.2", "2 个动作"],
    ["opp.threat.maxDamageWithinActions.3", "3 个动作"],
    ["opp.threat.lethalPPost", "后验"],
    ["opp.threat.burstPPost", "后验"],
    ["opp.estimate.revealed", "揭示"],
    ["opp.estimate.remaining.event", "未见证池"],
    ["opp.estimate.response.burst", "回应牌"],
    ["opp.estimate.holdP.331302", "至少 1 张"],
  ]
  for (const [field, needle] of fieldCases) {
    const info = fmtL1.fieldInfo(field)
    ok(`FIELD_RULES 认领 ${field}`, info.unknown !== true && info.label.includes(needle), `label=${info.label} unknown=${info.unknown}`)
  }
  // 全语料（L1 集成批次的三个臂）：0 个未识别字段
  {
    const unknown = new Set()
    for (const p of [L1_BASE, L1_BUDGET, L1_R1]) {
      if (!existsSync(p)) continue
      const plan = JSON.parse(readFileSync(p, "utf-8"))
      const all = [...(plan.rules ?? []), ...(plan.phases ?? []).flatMap((x) => x.rules ?? []), ...(plan.intents ?? []).flatMap((x) => x.rules ?? [])]
      for (const r of all) for (const c of r.when ?? []) for (const m of c.anyOf ?? [c]) if (fmtL1.fieldInfo(m.field).unknown) unknown.add(m.field)
      for (const b of plan.budget?.perTurn ?? []) for (const c of b.when ?? []) for (const m of c.anyOf ?? [c]) if (fmtL1.fieldInfo(m.field).unknown) unknown.add(m.field)
    }
    ok("L1 批次语料的 when 字段全部有中文标签（0 未识别）", unknown.size === 0, [...unknown].join(" | "))
  }

  // ── then.scoreWeights → 人话（纯函数）──
  ok("scoreWeightsTextOf：全量声明渲染", (() => {
    const t = scoreWeightsTextOf({ damage: 2, cost: -1, clamp: true, killBonus: 3, feature: [{ name: "declared_value", weight: 1.5 }, { name: "unknown_feature", weight: 9 }] })
    return t.includes("伤害×2") && t.includes("费用×-1") && t.includes("按剩余 HP clamp") && t.includes("斩杀×3") && t.includes("价值表取值×1.5") && t.includes("unknown_feature×9")
  })())
  ok("scoreWeightsTextOf：空对象 = 显式宣告走隐式权重", scoreWeightsTextOf({ }) === "加权 tie-break（全部走隐式权重）")
  ok("scoreWeightsTextOf：缺键 ⇒ null（不占位）", scoreWeightsTextOf(undefined) === null && scoreWeightsTextOf(null) === null)

  // ── sampling 两键（留痕）的机器可分辨判别 ──
  {
    const inconclusive = adoptionNoteOf({ adoptionNote: "inconclusive-adopted-without-strength-evidence (strength-gate: budget:inconclusive)" })
    ok("adoptionNoteOf：无 :error ⇒ 测了但不确定", inconclusive?.kind === "inconclusive" && inconclusive.error === false && inconclusive.groups[0]?.verdict === "inconclusive", JSON.stringify(inconclusive))
    const errored = adoptionNoteOf({ adoptionNote: "inconclusive-adopted-without-strength-evidence (strength-gate: budget:inconclusive:error)" })
    ok("adoptionNoteOf：带 :error ⇒ 根本没测成（机械可分辨）", errored?.kind === "error" && errored.error === true, JSON.stringify(errored))
    ok("adoptionNoteOf：缺键 ⇒ null（不是「闸没跑」）", adoptionNoteOf({ temperature: 0.2 }) === null)
    ok("discardBurnRiskOf：非空数组才有值", JSON.stringify(discardBurnRiskOf({ discardBurnRisk: [311502, 322008] })) === "[311502,322008]")
    ok("discardBurnRiskOf：空数组/缺键 ⇒ null（不画「0 张」）", discardBurnRiskOf({ discardBurnRisk: [] }) === null && discardBurnRiskOf({}) === null)
  }

  // ── parseArm：L1 批次的两个臂名；未知命名仍不猜 ──
  eq("parseArm 认 L1 批次 budget 臂", parseArm("budget", 0).arm, "budget")
  eq("parseArm 认 L1 批次 r1 臂", parseArm("r1", 0).arm, "r1")
  eq("parseArm 对未知命名仍返回 null（不猜）", parseArm("weird-name-here", 0).arm, null)

  // ── ⓪ 顶层段 diff（values / budget）：真实一对 ⇒ 整段删除 ──
  if (existsSync(L1_BUDGET) && existsSync(L1_R1)) {
    const basePlan = JSON.parse(readFileSync(L1_BUDGET, "utf-8"))
    const r1Plan = JSON.parse(readFileSync(L1_R1, "utf-8"))
    const d = diffPlans(basePlan, r1Plan)
    const bs = d.sections.find((s) => s.key === "budget")
    ok("diffPlans：budget 段的整段删除被识别（round1 的 r1 删了预算段）", bs?.status === "removed" && bs.counts.removed === 3 && bs.counts.changed === 3, JSON.stringify(bs?.counts))
    ok("diffPlans：顶层段变动计入 totals.changed / changed", d.totals.sectionsChanged === 3 && d.changed === true, `sectionsChanged=${d.totals.sectionsChanged} changed=${d.changed}`)
    const back = diffPlans(r1Plan, basePlan)
    ok("diffPlans：反向 ⇒ 整段新增", back.sections.find((s) => s.key === "budget")?.status === "added")
  } else {
    ok("L1 批次夹具存在（batches/{budget,r1}/plan.side0.json）", false, "缺真实产物 ⇒ 无法对账顶层段 diff")
  }

  // ── values 段：新增 / 改写 / 删除（合成对；全库当前无真实 values 产物）──
  {
    const a = { rules: [], opening: {}, values: { "defId:332006": { value: 3 }, "tag:food": { value: 1, perDie: -0.5 }, "defId:331102": { value: 2 } } }
    const b = { rules: [], opening: {}, values: { "defId:332006": { value: 4, perDie: -1 }, "tag:food": { value: 1, perDie: -0.5 }, "defId:330002": { value: 5 } } }
    const d = diffPlans(a, b)
    const vs = d.sections.find((s) => s.key === "values")
    eq("diffPlans：values 段的增/改/删计数", [vs.counts.added, vs.counts.modified, vs.counts.removed, vs.counts.same], [1, 1, 1, 1])
    ok("diffPlans：values 的改写能定位到具体键", vs.modified[0]?.baseIndex === 0 && vs.modified[0]?.curIndex === 0 && vs.added[0] === 2 && vs.removed[0] === 2)
    ok("diffPlans：values 整段新增/删除的 status", diffPlans({ rules: [] }, b).sections.find((s) => s.key === "values")?.status === "added" && diffPlans(b, { rules: [] }).sections.find((s) => s.key === "values")?.status === "removed")
    // budget 的改写（diceMax 变更）也算 modified，而不是「删一条 + 加一条」
    const c = { rules: [], opening: {}, budget: { perTurn: [{ when: [{ field: "round", op: "<=", value: 2 }], diceMax: 3 }] } }
    const e = { rules: [], opening: {}, budget: { perTurn: [{ when: [{ field: "round", op: "<=", value: 2 }], diceMax: 2 }] } }
    const bd = diffPlans(c, e).sections.find((s) => s.key === "budget")
    eq("diffPlans：budget 条目改 diceMax ⇒ 改写（不是增删两条）", [bd.counts.modified, bd.counts.added, bd.counts.removed], [1, 0, 0])
  }

  // ── trace 条目录像（真读盘）──
  // 夹具选择：round2 的 `budget-seatpairs` run 同时带 `thenMissBudget`（条目级）与
  // `summary.perRuleThenMissBudget`（整局级）；round1 的 `batches/budget` 只有前四族键
  // （那时 thenMissBudget 通道还没落地）——两处各证一段，正是"增量可选键"的真实形态。
  {
    const runDir = existsSync(join(L1_DS, "round2", "batches", "budget-seatpairs"))
      ? join(L1_DS, "round2", "batches", "budget-seatpairs")
      : join(L1_DS, "batches", "budget")
    const dg = existsSync(runDir) ? readTraceDigest(runDir) : null
    if (dg) {
      ok("readTraceDigest：取样上限生效且如实标记（sampled ≤ cap ≤ games）", dg.sampled <= 20 && dg.sampled <= dg.games, `sampled=${dg.sampled} games=${dg.games}`)
      ok("readTraceDigest：条目 budget 键读数（配额闸）", dg.budget.key > 0 && dg.budget.hit + dg.budget.miss === dg.budget.key && dg.budget.filtered > 0, JSON.stringify(dg.budget))
      ok("readTraceDigest：条目 chosen.diceSpent（含 0）与 diceSpentReset", dg.diceSpent.key > 0 && dg.diceSpent.zero + dg.diceSpent.positive === dg.diceSpent.key && dg.diceSpent.reset > 0, JSON.stringify(dg.diceSpent))
      ok("readTraceDigest：threat 新键（多步上界 + 后验腿）", dg.threat.maxDamageWithinActions2 > 0 && dg.threat.maxDamageWithinActions3 > 0 && dg.threat.lethalPPost > 0 && dg.threat.burstPPost > 0, JSON.stringify(dg.threat))
      ok("readTraceDigest：条目 thenMissBudget（正交归因）", dg.thenMissBudget.entries > 0 && dg.thenMissBudget.keys > 0 && Object.keys(dg.thenMissBudget.perRule).length > 0, JSON.stringify(dg.thenMissBudget.keys))
      ok("readTraceDigest：summary.perRuleThenMissBudget（整局口径）", dg.summaryThenMissBudget.games > 0 && Object.keys(dg.summaryThenMissBudget.perRule).length > 0, JSON.stringify(dg.summaryThenMissBudget.games))
      ok("readTraceDigest：条目录像 ≤ 5 条且每条带可读字段", dg.samples.length > 0 && dg.samples.length <= 5 && dg.samples.every((s) => s.game && s.method))
      ok("readTraceDigest：无 trace 的目录 ⇒ null（不写空态）", readTraceDigest(join(OUTPUT_DIR, "___no_such_run___")) === null)
      // round1 的 budget run：前四族键齐、thenMissBudget 通道尚未落地 ⇒ 读数如实为 0/无
      const dg1 = existsSync(join(L1_DS, "batches", "budget")) ? readTraceDigest(join(L1_DS, "batches", "budget")) : null
      if (dg1) {
        ok("readTraceDigest：旧一档 trace（无 thenMissBudget 通道）如实读 0，不虚报", dg1.budget.key > 0 && dg1.thenMissBudget.entries === 0 && dg1.summaryThenMissBudget.games === 0)
      }
      // 闸：没有 L1 决策面的 run 不读 trace（全库 17 万份，无差别读会拖垮索引）
      const evL1 = collectBattleEvidence(L1_DS)
      const budgetEv = evL1.get("bec939c7bf4c")
      const baseEv = evL1.get("8ccc6dee048d")
      ok("collectBattleEvidence：L1 run 级读数只挂在声明了 L1 键的树上", Boolean(budgetEv?.runReadings?.length) && !baseEv?.runReadings, `budget=${budgetEv?.runReadings?.length ?? 0} base=${baseEv?.runReadings?.length ?? 0}`)
      ok("collectBattleEvidence：seatPairs / perSeat 逐 run 落档（④）", (budgetEv?.runReadings ?? []).some((r) => r.seatPairs === true && r.perSeat?.side0 && r.perSeat?.side1), JSON.stringify((budgetEv?.runReadings ?? []).map((r) => !!r.seatPairs)))
      ok("collectBattleEvidence：①b 既有六指标逐字节不变（无新增/删键）", ["games", "wins", "losses", "draws", "avgRounds", "avgCoverage", "fallbackRate"].every((k) => k in (budgetEv ?? {})), Object.keys(budgetEv ?? {}).join(","))
      ok("collectBattleEvidence：dirRel 落档（内容发现根的 rel 可能为空串）", (budgetEv?.runReadings ?? []).every((r) => typeof r.dirRel === "string" && r.dirRel.length > 0), JSON.stringify((budgetEv?.runReadings ?? []).map((r) => r.dirRel)))
    } else {
      ok("L1 批次 trace 夹具存在（batches/budget/game-*/plan_trace.json）", false, "缺真实产物")
    }
  }

  // ── 反思产物（replay-report / reflection / strength-gate）：真实产物按 basePlanId 挂回 ──
  {
    const rec = collectReflectionArtifacts(join(L1_DS, "round2"))
    const r = rec.get("bec939c7bf4c")
    ok("collectReflectionArtifacts：按 basePlanId 挂回（不按目录名硬配）", Boolean(r), [...rec.keys()].join(","))
    const rep = r?.reports?.[0]
    ok("replay-report：resultClaims 两层求值落档（hit/hit）", rep?.resultClaims?.claims?.length === 2 && rep.resultClaims.claims.every((c) => c.status === "hit") && rep.resultClaims.reading?.pairs === 20, JSON.stringify(rep?.resultClaims?.claims?.map((c) => c.status)))
    ok("replay-report：patch 账（finalSource / 覆盖账）落档", rep?.patches?.length === 3 && rep.finalSource != null, JSON.stringify({ patches: rep?.patches?.length, finalSource: rep?.finalSource }))
    const gate = r?.gates?.[0]
    ok("strength-gate：gate-report 裁决 + ③ rounds 回合数差落档", gate?.verdict === "adopt" && gate.rounds?.diffAvg === -0.85 && gate.rounds?.method === "paired-mean-of-per-seed-round-diffs", JSON.stringify(gate?.rounds))
    ok("strength-gate：逐组目录形态落档（base/candidate 都在）", gate?.hasBase === true && gate?.hasCandidate === true && gate.label === "rerun-budget")
    ok("reflection：ruleVerdicts 的顶层段归因键 budget 落档（revise_budget）", (r?.verdicts ?? []).some((v) => v.ruleVerdicts.some((rv) => rv.ruleRef === "budget" && rv.source === "patch")), JSON.stringify((r?.verdicts ?? []).flatMap((v) => v.ruleVerdicts.map((x) => x.ruleRef))))
    // 修订稿的 sampling 留痕（discardBurnRisk 只在 round2 的修订稿上）
    const burn = [...(r?.gates ?? []), ...(r?.reports ?? [])].flatMap((x) => x.revisedSampling?.discardBurnRisk ?? x.revised?.sampling?.discardBurnRisk ?? [])
    ok("修订稿 sampling.discardBurnRisk 落档（③ 弃牌自相残杀留痕）", burn.length > 0, JSON.stringify(burn))
  }

  // ── batch-readings.json × manifest：数据面对账 ──
  {
    const brPath = join(VIEWER_DIR, "batch-readings.json")
    if (!existsSync(brPath)) {
      ok("batch-readings.json 存在（请先跑 build-manifest.mjs）", false)
    } else {
      const br = JSON.parse(readFileSync(brPath, "utf-8"))
      const manifest = JSON.parse(readFileSync(join(VIEWER_DIR, "manifest.json"), "utf-8"))
      const indexed = new Set(manifest.datasets.flatMap((d) => d.trees.map((t) => t.summary?.planId)).filter(Boolean))
      const ids = Object.keys(br.byPlanId ?? {})
      ok(`batch-readings 只收录索引里真有的树（${ids.length} 条）`, ids.every((id) => indexed.has(id)), ids.filter((id) => !indexed.has(id)).join(","))
      const treesWithRefl = manifest.datasets.flatMap((d) => d.trees).filter((t) => t.reflectionSummary)
      ok(`有反思产物的树都带 reflectionSummary 摘要（${treesWithRefl.length} 棵）`, treesWithRefl.length > 0 && treesWithRefl.every((t) => br.byPlanId[t.summary.planId]?.reflection), treesWithRefl.map((t) => t.summary.planId).join(","))
      // L1 集成批次：budget 树必须三处齐备（静态段 / 对局读数 / 反思产物）
      const l1 = manifest.datasets.find((d) => d.id === "l1-integration-battles-20261010")
      const budgetTree = l1?.trees.find((t) => t.gen === "budget")
      ok("L1 集成批次：budget 臂已入索引（现成的 r1←budget 代际 diff 案例）", Boolean(budgetTree) && budgetTree.summary.counts.budgetEntries === 3, budgetTree ? JSON.stringify(budgetTree.summary.counts) : "缺 budget 臂")
      ok("L1 集成批次：budget 树同时有对局读数与反思产物", Boolean(br.byPlanId[budgetTree?.summary.planId]?.runReading?.length) && Boolean(br.byPlanId[budgetTree?.summary.planId]?.reflection), JSON.stringify(Object.keys(br.byPlanId[budgetTree?.summary.planId] ?? {})))
      const r1Tree = l1?.trees.find((t) => t.gen === "r1")
      ok("L1 集成批次：r1 臂的上一代 = budget（changeSummary 非空）", Boolean(r1Tree?.changeSummary), JSON.stringify(r1Tree?.changeSummary))
    }
  }
}

console.log("\n── manifest 与磁盘一致性 ──")
{
  const manifestPath = join(VIEWER_DIR, "manifest.json")
  if (!existsSync(manifestPath)) {
    ok("manifest.json 存在（请先跑 build-manifest.mjs）", false)
  } else {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"))
    const names = JSON.parse(readFileSync(join(VIEWER_DIR, "names.json"), "utf-8")).names
    ok("manifest version", manifest.version === "PlanTreeManifestV1")
    ok("数据集非空", manifest.datasets.length > 0)
    ok("base 指向 output/ 根", manifest.base === "../")

    let trees = 0
    let missing = 0
    let mismatched = 0
    let unresolved = 0
    const unresolvedSample = []
    const gensSeen = new Set()
    for (const ds of manifest.datasets) {
      for (const t of ds.trees) {
        trees++
        gensSeen.add(t.gen)
        const abs = join(VIEWER_DIR, manifest.base, t.relPath)
        if (!existsSync(abs)) {
          missing++
          continue
        }
        const plan = JSON.parse(readFileSync(abs, "utf-8"))
        if (plan.planId !== t.summary.planId || plan.rules.length !== t.summary.counts.rules) mismatched++
        const bad = unresolvedIds(plan, names)
        unresolved += bad.length
        if (bad.length && unresolvedSample.length < 8) unresolvedSample.push(`${t.relPath}: ${bad.slice(0, 4).join(", ")}`)
      }
    }
    ok(`manifest 覆盖 ${trees} 棵树，relPath 全部可解析`, missing === 0, `missing=${missing}`)
    ok("每棵树摘要与 plan 原文一致（planId / 规则数）", mismatched === 0, `mismatched=${mismatched}`)
    ok("plan 中所有 defId 均可在名称表解析", unresolved === 0, `unresolved=${unresolved}\n      ${unresolvedSample.join("\n      ")}`)

    // ── 牌组身份：属于树，不属于单元 ──
    // 现场：candidates-ab-v40 的 plans/deepseek-v4.1-flash/ 一个目录里并排躺着 3 套牌
    // （d2 = 雷鹤 / d5 = 纳西妲·纯水精灵·菲谢尔 / d6 = 莫娜·凝光·芭芭拉），旧的单元级标签
    // 「最后写入者胜」，于是 d2 那棵树被标成「莫娜-凝光-芭芭拉」。
    const shareIdMap = JSON.parse(readFileSync(join(AGENT_PKG, "..", "assets-manager", "src", "data", "share_id.json"), "utf-8"))
    let charsChecked = 0
    let charsBad = 0
    const charsSample = []
    let codeBad = 0
    const codeSample = []
    let mixedLeak = 0
    const mixedSample = []
    for (const ds of manifest.datasets) {
      const mixed = ds.unitMixed ?? {}
      // ① 有歧义的单元**不许**留单元级标签（留着任何一套都是误导）
      for (const k of Object.keys(ds.unitLabels ?? {})) {
        const parts = k.split("|")
        const unitKey = `${parts[0]}|${parts.slice(2).join("|")}`
        if (mixed[unitKey]) {
          mixedLeak++
          if (mixedSample.length < 5) mixedSample.push(`${ds.id} unitLabels[${k}]`)
        }
      }
      for (const k of Object.keys(ds.unitDeckName ?? {})) {
        if (mixed[k]) {
          mixedLeak++
          if (mixedSample.length < 5) mixedSample.push(`${ds.id} unitDeckName[${k}]`)
        }
      }
      // ② unitMixed 的计数必须等于该单元下真的出现过几种 deckCode
      const byUnit = new Map()
      for (const t of ds.trees) {
        const key = `${t.model}|${t.unit}`
        if (!byUnit.has(key)) byUnit.set(key, new Set())
        if (t.ownDeckCode) byUnit.get(key).add(t.ownDeckCode)
      }
      for (const [key, n] of Object.entries(mixed)) {
        const real = byUnit.get(key)?.size ?? 0
        if (real !== n) {
          mixedLeak++
          if (mixedSample.length < 5) mixedSample.push(`${ds.id} unitMixed[${key}]=${n} 实际 ${real}`)
        }
      }
      // ③ 每棵树的 ownCharacters 必须与它自己 deckCode 解出来的一致
      for (const t of ds.trees) {
        const abs = join(VIEWER_DIR, manifest.base, t.relPath)
        if (!existsSync(abs)) continue
        const plan = JSON.parse(readFileSync(abs, "utf-8"))
        const planCode = plan.context?.deckCode ?? null
        if ((t.ownDeckCode ?? null) !== planCode) {
          codeBad++
          if (codeSample.length < 5) codeSample.push(`${t.relPath}: tree=${t.ownDeckCode} plan=${planCode}`)
        }
        if (!Array.isArray(t.ownCharacters)) continue
        charsChecked++
        const deck = decodeDeck(t.ownDeckCode, shareIdMap)
        if (!deck || deck.characters.join(",") !== t.ownCharacters.join(",")) {
          charsBad++
          if (charsSample.length < 5) charsSample.push(`${t.relPath}: ${t.ownCharacters} vs ${deck ? deck.characters : "解码失败"}`)
        }
      }
    }
    ok(
      `每棵树的 ownCharacters 与它自己的 deckCode 一致（${charsChecked} 棵）`,
      charsBad === 0 && charsChecked > 0,
      `${charsBad} 棵不符\n      ${charsSample.join("\n      ")}`,
    )
    ok("每棵树的 ownDeckCode 与 plan.context.deckCode 一致", codeBad === 0, `${codeBad} 棵不符\n      ${codeSample.join("\n      ")}`)
    ok("多牌组单元不留单元级牌组标签（歧义即撤下）", mixedLeak === 0, `${mixedLeak} 条\n      ${mixedSample.join("\n      ")}`)
    ok("语料里确实存在多牌组单元（否则上面的契约是空跑）", manifest.datasets.some((d) => Object.keys(d.unitMixed ?? {}).length > 0))

    // 代际标签词表：`rN`（锦标赛）/ `ARM_ORDER`（实验 run 的手臂名）/
    // `dN`（**产物演进，不是回归**：2026-10-01 新增的 route-a-gate-ab-20260930 /
    //   route-a-gate-ab2-20260930 是 battles 布局，运行目录名就是卡组名 d0/d1/d7，
    //   于是它进了 gen 轴；plans/portfolios 布局的卡组名进的是 label）。
    // `budget`（L1 批次 2026-10-09/10 的臂名）已进 `ARM_TOKEN_RE`，故走 arm 分支。
    // 2026-11 另有两种「目录名就是手臂标签」的形态，判据唯一来源 =
    // build-manifest 的 `isNewIterationArmLabel`：frozen rerun 的 e/v 与
    // mixed-batch 的 arm-<hex>、rule-ablation 的 arm-<NN>-<slug>。
    const genForm = (g) =>
      /^r\d+$/.test(g)
        ? "rN"
        : /^g\d+·(?:c\d+|ne\d+r?\d*|me\d+|pub)$/.test(g)
          ? "v3"
          : ARM_ORDER.includes(g)
            ? "arm"
            : /^d\d+$/.test(g)
              ? "deck"
              : parseArm(g, 0)?.arm === g
                ? "arm"
                : isNewIterationArmLabel(g)
                  ? "arm"
                  : null
    const badGens = [...gensSeen].filter((g) => genForm(g) === null)
    ok(
      `代际标签要么是 rN（锦标赛）/ gN·…（V3-Me 种群）/ 手臂名（实验 run）/ dN（battles 运行目录名）—— 实际 ${[...gensSeen].sort().join(",")}`,
      badGens.length === 0,
      `无法归类=${badGens.join(",")}`,
    )
    // 收紧：dN 形式的代际只应出现在 battles 布局；gN·… 形式的代际只应出现在 v3 布局
    const deckGenBad = manifest.datasets.filter((d) => d.layout !== "battles" && (d.genOrder ?? []).some((g) => /^d\d+$/.test(g))).map((d) => d.id)
    ok("dN 形式的代际只出现在 battles 布局（plans/portfolios 的卡组名进 label）", deckGenBad.length === 0, deckGenBad.join(" "))
    const v3GenBad = manifest.datasets.filter((d) => d.layout !== "v3" && (d.genOrder ?? []).some((g) => /^g\d+·/.test(g))).map((d) => d.id)
    ok("gN·… 形式的代际只出现在 v3 布局", v3GenBad.length === 0, v3GenBad.join(" "))
    ok("每个数据集都声明了 genOrder", manifest.datasets.every((d) => Array.isArray(d.genOrder) && (d.trees.length === 0 || d.genOrder.length > 0)))
    ok("两种布局都被索引到", new Set(manifest.datasets.map((d) => d.layout)).size >= 2, manifest.datasets.map((d) => `${d.id}:${d.layout}`).join(" "))
    ok("名称表非空", Object.keys(names).length > 1000)

    // 静态遮蔽诊断在真实产物上的产出（信息性统计 + 一条稳健硬断言）
    let shadowedRules = 0
    let treesWithShadow = 0
    for (const ds of manifest.datasets) {
      for (const t of ds.trees) {
        const plan = JSON.parse(readFileSync(join(VIEWER_DIR, manifest.base, t.relPath), "utf-8"))
        const n = findShadowed(plan.rules).size
        shadowedRules += n
        if (n > 0) treesWithShadow++
      }
    }
    console.log(`    · 静态遮蔽：${shadowedRules} 条规则 / ${treesWithShadow} 棵树（共 ${trees} 棵）`)
    ok("静态遮蔽诊断在真实产物上有产出", shadowedRules > 0 && treesWithShadow > 0)

    // 索引侧「相邻代变动摘要」必须与浏览器端现算一致（同一判据、同一实现）
    let csChecked = 0
    let csMismatch = 0
    let csR0 = 0
    const csSample = []
    for (const ds of manifest.datasets) {
      const planCache = new Map()
      const readPlan = (rel) => {
        if (!planCache.has(rel)) planCache.set(rel, JSON.parse(readFileSync(join(VIEWER_DIR, manifest.base, rel), "utf-8")))
        return planCache.get(rel)
      }
      const byKey = new Map(ds.trees.map((t) => [t.key, t]))
      const byCtx = new Map()
      for (const t of ds.trees) {
        const k = `${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`
        if (!byCtx.has(k)) byCtx.set(k, new Map())
        byCtx.get(k).set(t.gen, t)
      }
      const order = ds.genOrder ?? []
      for (const t of ds.trees) {
        // 「上一代」：V3 / V3-Me 树若带谱系父指针 `t.v3.diffBaseKey`，直接按真实父代对比；
        // 并行种子 `g0·c*` 等无父代的 V3 树视作首代；其余沿同一上下文线性回找 genOrder 中上一代
        let baseTree = t.v3?.diffBaseKey ? byKey.get(t.v3.diffBaseKey) ?? null : null
        if (!baseTree && !t.v3?.kind) {
          const byGen = byCtx.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`)
          const at = order.indexOf(t.gen)
          for (let i = at - 1; i >= 0; i--) {
            if (byGen.has(order[i])) {
              baseTree = byGen.get(order[i])
              break
            }
          }
        }
        if (baseTree == null) {
          csR0++
          if (t.changeSummary) csMismatch++
          continue
        }
        const recomputed = diffPlans(readPlan(baseTree.relPath), readPlan(t.relPath))
        const cs = t.changeSummary
        csChecked++
        const expect = { base: baseTree.gen, added: recomputed.totals.added, removed: recomputed.totals.removed, modified: recomputed.totals.modified, priority: recomputed.totals.priority, reason: recomputed.totals.reason, same: recomputed.totals.same, changed: recomputed.totals.changed, openingChanged: recomputed.totals.openingChanged }
        const bad = !cs || Object.entries(expect).some(([k, v]) => cs[k] !== v)
        if (bad) {
          csMismatch++
          if (csSample.length < 5) csSample.push(`${t.relPath}: manifest=${JSON.stringify(cs)} recomputed=${JSON.stringify(expect)}`)
        }
      }
    }
    ok(`每个「非首代」的变动摘要与现算一致（${csChecked} 棵）`, csMismatch === 0, `mismatched=${csMismatch}\n      ${csSample.join("\n      ")}`)
    ok(`无上一代的树不写变动摘要（${csR0} 棵）`, csR0 > 0)

    // 渲染契约：规则必须有合法 then；opening 三节**没有 then**（渲染器必须分支处理，
    // 曾经把 mulligan 条目喂给规则渲染器 → 界面上一堆 "unknown unknown"）
    {
      const ACTION_CASES = new Set(["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"])
      let rules = 0
      let badThen = 0
      let openingEntries = 0
      let openingWithThen = 0
      let unknownCase = 0
      const badSample = []
      for (const ds of manifest.datasets) {
        for (const t of ds.trees) {
          const plan = JSON.parse(readFileSync(join(VIEWER_DIR, manifest.base, t.relPath), "utf-8"))
          const allRules = [...(plan.rules ?? []), ...(plan.phases ?? []).flatMap((p) => p.rules ?? [])]
          for (const r of allRules) {
            rules++
            if (!r?.then || typeof r.then.action_case !== "string") {
              badThen++
              if (badSample.length < 5) badSample.push(`${t.relPath}: 缺 then`)
              continue
            }
            if (!ACTION_CASES.has(r.then.action_case)) {
              unknownCase++
              if (badSample.length < 5) badSample.push(`${t.relPath}: action_case=${r.then.action_case}`)
            }
          }
          for (const key of ["chooseActive", "mulligan", "reroll"]) {
            for (const e of plan.opening?.[key] ?? []) {
              openingEntries++
              if (e && typeof e === "object" && "then" in e) openingWithThen++
            }
          }
        }
      }
      ok(
        `全部规则都有合法 action_case（${rules} 条）`,
        badThen === 0 && unknownCase === 0,
        `badThen=${badThen} unknownCase=${unknownCase} :: ${badSample.join(" | ")}`,
      )
      ok(`opening 条目均无 then（${openingEntries} 条，渲染器必须分支处理）`, openingWithThen === 0, `withThen=${openingWithThen}`)
      ok("语料里确实存在 opening 条目（否则上面的契约是空跑）", openingEntries > 0)

      // ── 锚点断言旁档（AnchorAssertionsV1）：邻接查找必须真的找到东西 ──
      const anchored = manifest.datasets.flatMap((d) => d.trees).filter((t) => t.anchor)
      ok(`部分树挂上了锚点断言旁档（${anchored.length} 棵）`, anchored.length > 0)
      if (anchored.length) {
        const bad = anchored.filter((t) => !Array.isArray(t.anchor.killMath) || typeof t.anchor.version !== "string")
        ok("锚点旁档形状正确（version + killMath 数组）", bad.length === 0, bad.slice(0, 3).map((t) => t.relPath).join(" | "))
        const withCombo = anchored.filter((t) => (t.anchor.comboLines ?? []).length > 0).length
        ok(`锚点旁档里 comboLines 非空（${withCombo} 棵）`, withCombo > 0)
        // 旧旁档没有 warnings 键 ⇒ 读侧必须能区分「n/a」与「空」
        const nA = anchored.filter((t) => t.anchor.warnings === undefined).length
        ok(`存在无 warnings 键的旧旁档（${nA} 棵，渲染器要显示 n/a 而不是「无 warning」）`, nA > 0)
      }
      ok(
        "readAnchorSidecar 对不存在的计划返回 null",
        readAnchorSidecar(join(OUTPUT_DIR, "___no_such_plan___.json")) === null,
      )

      // ── 测量读数（protocol v3 家族）：报告清单 + 逐树连接 ──
      const dsWithReports = (manifest.datasets ?? []).filter((d) => (d.readingReports ?? []).length)
      ok(`有数据集带测量读数报告（${dsWithReports.length} 个）`, dsWithReports.length > 0, dsWithReports.map((d) => d.id).join(" "))
      const readingTrees = manifest.datasets.flatMap((d) => d.trees).filter((t) => Array.isArray(t.readings) && t.readings.length)
      ok(`部分树按 planId 连接上了测量读数（${readingTrees.length} 棵）`, readingTrees.length > 0)
      if (readingTrees.length) {
        // 尺度纪律：逐树读数里凡带 contrasts 的，必须带 deltaLogit（否则无法重算全尺度）
        const contrastRecs = readingTrees.flatMap((t) => t.readings.filter((r) => (r.contrasts ?? []).length))
        ok(`存在带对比读数的 arena 记录（${contrastRecs.length} 条）`, contrastRecs.length > 0)
        const noLogit = contrastRecs.flatMap((r) => r.contrasts).filter((c) => typeof c.deltaLogit !== "number")
        ok("全部对比读数都带 deltaLogit（可现算全尺度）", noLogit.length === 0, `missing=${noLogit.length}`)
        // 现存报告都是 F10 勘误前的产物 ⇒ 必须全部被判为需要重算
        const legacy = contrastRecs.flatMap((r) => r.contrasts).filter((c) => c.ci95Method !== "logistic")
        ok(`现存对比读数全部标记为 legacy 半尺度（${legacy.length} 条）`, legacy.length > 0)
        const g = readingTrees.flatMap((t) => t.readings).filter((r) => r.report.endsWith("gate-report.json"))
        if (g.length) {
          ok("gate 读数带 adoptionBlocked（采纳决策的唯一判据）", g.every((r) => typeof r.adoptionBlocked === "boolean"))
        }
      }
      const iterate = (manifest.datasets ?? []).flatMap((d) => d.iterateReadings ?? [])
      if (iterate.length) {
        const anchorMode = iterate.filter((i) => i.perPlanJoinable === false)
        ok(`anchor 模式的 iterate 读数被标为不可逐树连接（${anchorMode.length} 份）`, anchorMode.length > 0)
        ok("iterate 逐臂读数非空", iterate.some((i) => Object.keys(i.perArm ?? {}).length > 0))
      }
    }
  }
}

// ── V3 / V3-Me 演化管线适配（布局发现 · 扫描器 · 分层意图命中键） ───────────
{
  eq(
    "ruleHitKey：无 layerPrefix 时保持旧 canonical 形态",
    ruleHitKey({ scope: "global", priority: 10, intentId: "fork_liusu" }),
    "intent:fork_liusu:global:10",
  )
  eq(
    "ruleHitKey：带 layerPrefix 时拼出 V3 分层意图键",
    ruleHitKey({ scope: "global", priority: 10, intentId: "fork_liusu", layerPrefix: "general:" }),
    "general:intent:fork_liusu:global:10",
  )
  eq(
    "ruleHitKey：script 步序分层键",
    ruleHitKey({ scope: "script", priority: 2, intentId: "ramp", layerPrefix: "single:train:" }),
    "single:train:intent:ramp:script:2",
  )
  const sampleHits = {
    "general:intent:fork_liusu:global:10": 16,
    "single:train:intent:cryo_pressure:global:11": 5,
    "intent:legacy_intent:global:8": 3,
    "global:60": 183,
  }
  eq(
    "resolveRuleHit：General 分层意图命中",
    resolveRuleHit(sampleHits, { scope: "global", priority: 10, intentId: "fork_liusu", layer: "general" }),
    { key: "general:intent:fork_liusu:global:10", count: 16 },
  )
  eq(
    "resolveRuleHit：Single 分层意图命中",
    resolveRuleHit(sampleHits, { scope: "global", priority: 11, intentId: "cryo_pressure", layer: "single", label: "train" }),
    { key: "single:train:intent:cryo_pressure:global:11", count: 5 },
  )
  eq(
    "resolveRuleHit：旧无层前缀意图向后兼容",
    resolveRuleHit(sampleHits, { scope: "global", priority: 8, intentId: "legacy_intent", layer: "general" }),
    { key: "intent:legacy_intent:global:8", count: 3 },
  )

  const formalId = "v3-formal-multigen-crn32-20261206-153626"
  const formalDir = join(OUTPUT_DIR, formalId)
  if (existsSync(formalDir)) {
    ok("isV3EvolutionRoot：识别多臂正式实验目录", isV3EvolutionRoot(formalDir))
    eq("probeNamedLayout：V3 多臂目录 ⇒ v3", probeNamedLayout(formalDir), "v3")
    eq("serveProbeRoot：V3 多臂目录 ⇒ v3", await serveProbeRoot(formalDir), "v3")
    const ds = scanV3(formalId)
    ok("scanV3：成功产出数据集", Boolean(ds) && ds.layout === "v3")
    eq("scanV3：4 个演化臂齐备", ds.v3.arms.map((a) => a.arm), ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"])
    ok("scanV3：所有 General 树均有 behaviorId", ds.trees.filter((t) => t.layer === "general").every((t) => Boolean(t.v3?.behaviorId)))
    ok("scanV3：包含双 MetaInsight", ds.v3.arms.filter((a) => a.pipeline === "population").every((a) => (a.population?.metaInsights?.length ?? 0) >= 1))
    ok("scanV3：包含后冻结 H 池 24 条轨迹与 6 组配对对比", (ds.v3.heldout?.rows?.length ?? 0) === 24 && (ds.v3.heldout?.comparisons?.length ?? 0) === 6)
    ok("v3BattleRunDirs：定向扫描返回实战 run 目录", v3BattleRunDirs(formalDir).length > 200)
  }
  const singleId = "v3-active-single-20261205-105233"
  const singleDir = join(OUTPUT_DIR, singleId)
  if (existsSync(singleDir)) {
    ok("isV3EvolutionRoot：识别单臂演化目录", isV3EvolutionRoot(singleDir))
    eq("probeNamedLayout：V3 单臂目录 ⇒ v3", probeNamedLayout(singleDir), "v3")
    eq("serveProbeRoot：V3 单臂目录 ⇒ v3", await serveProbeRoot(singleDir), "v3")
  }
}

console.log("\n── 流程图纯函数（Plan A：compactCondBadge / buildFlowModel） ──")
{
  const mfNames = existsSync(join(VIEWER_DIR, "names.json"))
    ? JSON.parse(readFileSync(join(VIEWER_DIR, "names.json"), "utf-8")).names
    : { "1104": ["重云", "character"], "11042": ["重华叠霜", "skill"], "331102": ["粉碎之冰", "card"] }
  const fmtFlow = createFormatters(mfNames)
  const sampleBadgeFields = [
    ["dice", { field: "dice.cryo+omni", op: ">=", value: 3 }, (b) => b.kind === "dice" && b.svg === "DiceCryo" && b.op === "≥" && b.valText === "3"],
    ["hp", { field: "self.active.hp", op: "<=", value: 4 }, (b) => b.svg === "HealthIcon" && b.miniTag === "血量" && b.op === "≤" && b.valText === "4"],
    ["energy", { field: "self.active.energy", op: ">=", value: 2 }, (b) => b.svg === "EnergyIconActive" && b.miniTag === "充能" && b.op === "≥" && b.valText === "2"],
    ["card", { field: "hand.hasCard.331102", op: "==", value: true }, (b) => b.kind === "card" && b.cardId === 331102 && b.miniTag === "手牌" && b.valText === "✓"],
    ["hand.count", { field: "hand.count", op: ">=", value: 4 }, (b) => b.svg === "CardCountHintBlue" && b.miniTag === "手牌" && b.op === "≥" && b.valText === "4"],
    ["round", { field: "round", op: "==", value: 1 }, (b) => b.svg === "RoundTurnBlue" && b.miniTag === "回合" && b.valText === "1"],
    ["threat", { field: "opp.threat.lethal", op: "==", value: true }, (b) => b.svg === "DamageIcon" && b.sideTag === "对手" && b.miniTag === "可斩杀" && b.valText === "✓"],
    ["flag", { field: "plan.flag.burst_ready", op: "==", value: true }, (b) => b.svg === "TriggerIcon" && b.valText === "✓"],
    [
      "anyOf",
      { anyOf: [{ field: "dice.cryo", op: ">=", value: 2 }, { field: "hand.hasCard.331102", op: "==", value: true }] },
      (b) => b.kind === "anyof" && Array.isArray(b.members) && b.members.length === 2,
    ],
  ]
  for (const [label, cond, pred] of sampleBadgeFields) {
    const b = compactCondBadge(fmtFlow, cond)
    ok(`compactCondBadge：${label} 图标化且无 unknown/undefined`, pred(b) && !/unknown|undefined/i.test(`${b.shortLabel}${b.valText}`), JSON.stringify(b))
  }

  // 无边 V2（合成夹具）⇒ intent-ladder
  const ladderFm = buildFlowModel(fmtFlow, {
    version: "GamePlanV2",
    opening: {},
    intents: [
      { id: "a", kind: "setup", entry_priority: 100, entry_when: [], rules: [] },
      { id: "b", kind: "burst", entry_priority: 500, entry_when: [], rules: [] },
    ],
    rules: [],
  })
  eq("buildFlowModel：无边意图网 ⇒ intent-ladder", ladderFm.mode, "intent-ladder")
  eq("buildFlowModel：无边意图网按 entry_priority 降序", ladderFm.intents.map((i) => i.id), ["b", "a"])

  // V3 正式树（实际含 next 边 ⇒ mesh-dag + 主干/尾部分组不丢规则 + opening.selectCard）
  const v3SamplePath = join(OUTPUT_DIR, "v3-formal-multigen-crn32-20261206-153626", "out", "v3-mental", "r3", "proposal", "plans", "general.r3.json")
  if (existsSync(v3SamplePath)) {
    const p = JSON.parse(readFileSync(v3SamplePath, "utf-8"))
    const fm = buildFlowModel(fmtFlow, p, { layer: "general", label: null })
    eq("buildFlowModel：V3 正式树按是否含 next 边自动归类", fm.mode, fm.mesh.edges.length > 0 ? "mesh-dag" : "intent-ladder")
    eq("buildFlowModel：意图按 entry_priority 降序排列", fm.intents.map((i) => i.entryPriority), [...fm.intents.map((i) => i.entryPriority)].sort((a, b) => b - a))
    const tailCount = fm.global.tailGroups.reduce((s, g) => s + g.items.length, 0)
    eq("buildFlowModel：主干 + 尾部折叠组覆盖全部全局规则（0 丢失）", fm.global.primaryRules.length + tailCount, (p.rules ?? []).length)
    ok("buildFlowModel：支持读取 opening.selectCard", fm.opening.selectCard.length === (p.opening?.selectCard?.length ?? 0) && fm.opening.selectCard.length > 0)
  }

  // compactCondBadge：角色特定属性保留头像 + 属性 SVG
  const chEnergy = compactCondBadge(fmtFlow, { field: "self.characters.1104.energy", op: "==", value: 0 })
  ok("compactCondBadge：角色充能同时保留 cardId 与 svg", chEnergy.kind === "svg" && chEnergy.cardId === 1104 && chEnergy.svg === "EnergyIconEmpty", JSON.stringify(chEnergy))

  // buildFlowModel：diffPlans 接入后的 removedGlobal 与 diffCounts
  {
    const baseP = { version: "GamePlanV1", opening: {}, rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" } }] }
    const curP = { version: "GamePlanV1", opening: {}, rules: [{ priority: 10, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "elementalTuning" } }] }
    const d = diffPlans(baseP, curP)
    const fm = buildFlowModel(fmtFlow, curP, null, { diff: d })
    ok("buildFlowModel：记录 removedGlobal 与 diffCounts", fm.removedGlobal.length === 1 && fm.diffCounts.added === 1 && fm.diffCounts.removed === 1, JSON.stringify(fm.diffCounts))
  }

  // V2 意图网（mesh-v2-p4-tournament-20260915 ⇒ mesh-dag）
  const v2SamplePath = join(OUTPUT_DIR, "mesh-v2-p4-tournament-20260915", "plans", "deepseek-flash", "d0s1-v2", "single.r2.json")
  if (existsSync(v2SamplePath)) {
    const p = JSON.parse(readFileSync(v2SamplePath, "utf-8"))
    const fm = buildFlowModel(fmtFlow, p, { layer: "single", label: null })
    eq("buildFlowModel：V2 含显式转移边 ⇒ mesh-dag", fm.mode, "mesh-dag")
    ok("buildFlowModel：V2 保留拓扑边", (fm.mesh?.edges?.length ?? 0) > 0)
  }

  // 脚本步序列（option-seq-stacked2-20260930）
  const seqSamplePath = join(OUTPUT_DIR, "option-seq-stacked2-20260930", "plans", "d0.json")
  if (existsSync(seqSamplePath)) {
    const p = JSON.parse(readFileSync(seqSamplePath, "utf-8"))
    const fm = buildFlowModel(fmtFlow, p, { layer: "single", label: "d0" })
    ok("buildFlowModel：保留意图内 scriptSteps", fm.intents.some((i) => i.scriptSteps.length > 0))
  }

  // V1 线性回退（无 intents ⇒ linear）
  const v1Fm = buildFlowModel(fmtFlow, { version: "GamePlanV1", opening: {}, rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" } }] })
  eq("buildFlowModel：V1 无 intents ⇒ linear", v1Fm.mode, "linear")
}

{
  console.log("\n── V4 适配（谓词 / 直接臂发现 / LocalSearchV1 / 分桶重掷 / 手牌策略 / 阵亡补位 / 阶段意图） ──")
  const mfNamesV4 = existsSync(join(VIEWER_DIR, "names.json"))
    ? JSON.parse(readFileSync(join(VIEWER_DIR, "names.json"), "utf-8")).names
    : { "1104": ["重云", "character"], "1407": ["雷泽", "character"], "322002": ["立本", "card"], "330002": ["磐岩盟契", "card"], "332006": ["立本", "card"], "312009": ["饰金之梦", "card"] }
  const fmtV4 = createFormatters(mfNamesV4)

  // 1) 六族 V4 战术可表达性谓词（FIELD_RULES + compactCondBadge）
  const v4CondCases = [
    ["endPhase.ifBothEndNow.opponent.active.projectedHp", "<=", 4],
    ["endPhase.ifBothEndNow.opponent.active.projectedHpIsExact", "==", true],
    ["endPhase.ifBothEndNow.self.supports.322002.willTrigger", "==", true],
    ["self.nextActive.hp", "<=", 3],
    ["opponent.nextActive.defId", "==", 1104],
    ["opponent.nextActive.alive", "==", true],
    ["self.active.frozen", "==", false],
    ["opponent.characters.1104.canAct", "==", true],
    ["opponent.characters.withAura.cryo.count", ">=", 2],
  ]
  for (const [field, op, value] of v4CondCases) {
    const cond = { field, op, value }
    const fRes = fmtV4.condition(cond)
    const cRes = compactCondBadge(fmtV4, cond)
    ok(`V4 FIELD_RULES 识别 ${field}`, fRes.cat !== "unknown" && !fRes.label.includes("未知字段"), JSON.stringify(fRes))
    ok(`V4 compactCondBadge 识别 ${field}`, Boolean(cRes.cat) && cRes.cat !== "unknown", JSON.stringify(cRes))
  }

  // 2) 真实 V4 语料零 unknown 检查（v4-route-a-paid-light-repository-01 & -02）
  const walkPlanConds = (plan) => {
    const out = []
    for (const r of plan.rules ?? []) out.push(...(r.when ?? []))
    for (const ph of plan.phases ?? []) {
      out.push(...(ph.when ?? []))
      for (const r of ph.rules ?? []) out.push(...(r.when ?? []))
    }
    for (const it of plan.intents ?? []) {
      for (const k of ["entryWhen", "successWhen", "failWhen", "interruptWhen"]) out.push(...(it[k] ?? []))
      for (const e of it.next ?? []) out.push(...(e.condition ?? []))
      for (const r of it.rules ?? []) out.push(...(r.when ?? []))
    }
    for (const k of ["chooseActive", "mulligan", "reroll"]) {
      for (const r of plan.opening?.[k] ?? []) out.push(...(r.when ?? []))
    }
    for (const r of plan.onDefeatChooseActive ?? []) out.push(...(r.when ?? []))
    for (const r of plan.selectCard ?? []) out.push(...(r.when ?? []))
    for (const r of plan.budget?.perTurn ?? []) out.push(...(r.when ?? []))
    if (Array.isArray(plan.localSearch?.when)) out.push(...plan.localSearch.when)
    return out
  }
  for (const repoName of ["v4-route-a-paid-light-repository-01", "v4-route-a-paid-light-repository-02"]) {
    const repoDir = join(OUTPUT_DIR, repoName)
    if (!existsSync(repoDir)) continue
    const probed = probeNamedLayout(repoDir)
    const sProbed = await serveProbeRoot(repoDir)
    eq(`直接臂 V4 布局双探针一致 (${repoName})`, [probed, sProbed], ["v3", "v3"])
    ok(`isV3EvolutionRoot 识别直接臂 (${repoName})`, isV3EvolutionRoot(repoDir))
    const dsV4 = scanV3(repoName)
    const v4Trees = dsV4.trees.filter((t) => t.v3?.armVersion === "v4")
    ok(`${repoName} 扫出 V4 臂决策树`, v4Trees.length > 0 && dsV4.v3.hasV4 === true, `v4Trees=${v4Trees.length}`)
    ok(`${repoName} v3BattleRunDirs 非空`, v3BattleRunDirs(repoDir).length > 0)
    if (repoName.endsWith("-02")) {
      ok(`${repoName} 挂载 v4Analysis`, Boolean(dsV4.v3.v4Analysis), JSON.stringify(dsV4.v3.v4Analysis))
    }
    const unk = []
    for (const t of v4Trees) {
      const p = JSON.parse(readFileSync(join(OUTPUT_DIR, t.relPath), "utf-8"))
      for (const c of walkPlanConds(p)) {
        if (fmtV4.condition(c).cat === "unknown") unk.push(`${t.gen}:${c?.field}`)
      }
    }
    eq(`${repoName} 全部 V4 树条件字段 0 unknown`, unk, [])
  }

  // 3) V4 collectDefIds 支持 V4 when 字段
  const v4DefIds = collectDefIds({
    version: "GamePlanV2",
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    onDefeatChooseActive: [{ when: [{ field: "endPhase.ifBothEndNow.self.supports.322002.willTrigger", op: "==", value: true }], characterDefId: 1104 }],
    rules: [{ priority: 1, when: [{ field: "self.characters.1407.hp", op: ">", value: 1 }], then: { action_case: "declareEnd" } }],
  })
  ok("collectDefIds 收集 V4 endPhase/defeatChooseActive defId", v4DefIds.has(322002) && v4DefIds.has(1104) && v4DefIds.has(1407))

  // 4) local-search-scale-01 扫描、LocalSearchV1 摘要与 side0/side1 轨迹读数
  if (existsSync(join(OUTPUT_DIR, "local-search-scale-01"))) {
    const lsDs = scanPlans("local-search-scale-01", ".")
    eq("local-search-scale-01 扫出 40 棵树（4 卡组×2 臂×5 轮）", lsDs.trees.length, 40)
    eq("local-search-scale-01 代际折叠为 r0..r4", lsDs.generations, ["r0", "r1", "r2", "r3", "r4"])
    const trtR4 = lsDs.trees.find((t) => t.unit === "decks/leilang/treatment" && t.gen === "r4")
    ok("local-search-scale-01 treatment r4 summary 含 localSearch", Boolean(trtR4?.summary?.localSearch?.enabled))
    const trtPlan = JSON.parse(readFileSync(join(OUTPUT_DIR, trtR4.relPath), "utf-8"))
    const impSum = VIEWER_API.summarizeImportedPlan(trtPlan)
    eq("summarizeImportedPlan 与 build-manifest V4 localSearchEnabled 口径一致", impSum.counts.localSearchEnabled, trtR4.summary.counts.localSearchEnabled)
    const h2hSample = join(OUTPUT_DIR, "local-search-scale-01", "h2h", "batches", "r4", "leilang_vs_leilang")
    if (existsSync(h2hSample)) {
      const d0 = readTraceDigest(h2hSample, { cap: 4, side: 0 })
      const d1 = readTraceDigest(h2hSample, { cap: 4, side: 1 })
      ok("readTraceDigest side=0 读取 treatment localSearch 改写", (d0?.localSearch?.ran ?? 0) > 0 && (d0?.localSearch?.overrides?.length ?? 0) > 0, JSON.stringify(d0?.localSearch))
      eq("readTraceDigest side=1 读取 control 侧 localSearch=0", d1?.localSearch?.ran ?? 0, 0)
    }
  }

  // 5) 合成 V4 变更比较与流程图模型（onDefeatChooseActive / reroll.buckets / handPolicy / localSearch / phaseClass）
  {
    const baseV4 = {
      version: "GamePlanV2",
      opening: {
        chooseActive: [{ when: [], characterDefId: 1104 }],
        mulligan: [],
        reroll: [{ when: [], keepElements: ["cryo"], minKeep: 2 }],
      },
      onDefeatChooseActive: [{ when: [], characterDefId: 1104, reason: "r0" }],
      handPolicy: { protect: [{ cardDefId: 332006, reason: "保立本" }] },
      localSearch: { enabled: true, triggers: ["pre_fallback"], maxDepth: 2, beamWidth: 3 },
      intents: [{
        id: "open",
        kind: "setup",
        phaseClass: "opening",
        allowEarlyEndForInitiative: false,
        entryPriority: 100,
        entryWhen: [],
        rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" } }],
      }],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" } }],
    }
    const curV4 = {
      version: "GamePlanV2",
      opening: {
        chooseActive: [{ when: [], characterDefId: 1104 }],
        mulligan: [],
        reroll: [{
          when: [],
          keepOmni: true,
          intentIds: ["close"],
          buckets: [{ kind: "element", element: "cryo", minCount: 3, priority: 1 }],
        }],
      },
      onDefeatChooseActive: [{ when: [], characterDefId: 1407, reason: "r1" }],
      handPolicy: {
        protect: [{ cardDefId: 332006, reason: "保立本" }],
        latePlayMaxRound: [{ cardDefId: 330002, lastRound: 2, reason: "早开" }],
      },
      localSearch: { enabled: true, triggers: ["pre_fallback", "after_rule_match"], maxDepth: 3, beamWidth: 4 },
      intents: [{
        id: "open",
        kind: "setup",
        phaseClass: "convert",
        allowEarlyEndForInitiative: true,
        entryPriority: 100,
        entryWhen: [],
        handPolicy: { preferDiscard: [{ cardDefId: 312009, priority: 1, reason: "弃" }] },
        rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" } }],
      }],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" } }],
    }
    const dV4 = diffPlans(baseV4, curV4)
    ok("diffPlans 捕获 onDefeatChooseActive 与 reroll.buckets 变动", dV4.totals.openingChanged >= 2, JSON.stringify(dV4.opening))
    const hpSec = dV4.sections.find((s) => s.key === "handPolicy")
    const lsSec = dV4.sections.find((s) => s.key === "localSearch")
    ok("diffPlans 生成 handPolicy / localSearch 段差异", Boolean(hpSec?.counts?.added) && Boolean(lsSec?.counts?.modified), JSON.stringify({ hpSec: hpSec?.counts, lsSec: lsSec?.counts }))
    const openChg = dV4.mesh?.changed?.find((c) => c.cur.id === "open")
    const chgKeys = (openChg?.fields ?? []).map((f) => f.key)
    ok("diffMeshes 捕获 phaseClass / allowEarlyEndForInitiative / handPolicy", chgKeys.includes("phaseClass") && chgKeys.includes("allowEarlyEndForInitiative") && chgKeys.includes("handPolicy"), JSON.stringify(chgKeys))
    const fmV4 = buildFlowModel(fmtV4, curV4, null, { diff: dV4 })
    ok("buildFlowModel 暴露 V4 字段与阶段类别", fmV4.v4.defeatChooseActiveCount === 1 && fmV4.v4.localSearchEnabled && fmV4.v4.hasPhaseClass && fmV4.intents[0].phaseClass === "convert")
  }
}

/** 抽查：plan 里出现的 defId 是否都能在名称表解析（0 未解析 = 名称表与数据源对齐） */
function unresolvedIds(plan, names) {
  const bad = []
  const seeThen = (then) => {
    for (const key of ["card_def_id", "skill_def_id"]) {
      const id = then?.[key]
      if (id != null && !names[String(id)]) bad.push(`${key}=${id}`)
    }
    if (typeof then?.target === "number" && !names[String(then.target)]) bad.push(`target=${then.target}`)
  }
  for (const r of plan.opening?.chooseActive ?? []) {
    if (r?.characterDefId != null && !names[String(r.characterDefId)]) bad.push(`chooseActive=${r.characterDefId}`)
  }
  for (const r of plan.opening?.mulligan ?? []) {
    for (const k of ["keep", "toss"]) {
      const id = r?.[k]?.cardDefId
      if (id != null && !names[String(id)]) bad.push(`mulligan.${k}=${id}`)
    }
  }
  for (const r of [...(plan.rules ?? []), ...(plan.phases ?? []).flatMap((p) => p.rules ?? [])]) seeThen(r?.then)
  return bad
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
