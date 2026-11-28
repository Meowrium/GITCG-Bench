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
 * opp.threat.* 字段：对手回合威胁的玩家视角派生估计。
 *
 * 语义纪律（写进 field-reference 的同一口径）：
 * - 这是**上界/概率估计**，不是 preview 级精确：对手手牌内容（增伤牌/共鸣/速切）
 *   不可见，永远估计不到；骰面隐藏，支付能力按"骰面全部可用"上界
 *   （maxDamage/burstReady/lethal）或骰子分布先验概率（burstP/lethalP，dice-prior.ts）。
 * - 伤害数值来自 @gi-tcg/data 源码的静态解析（character-profiles/source-parser），
 *   成本来自 GameData。钉旧版本开局的对局可能与新版本源码数值有出入——
 *   上界性质不变，但绝对值以引擎 preview 为准。
 * - **成本口径（2026-09-19 P2-e1 显式声明 + P4-e2 部分修正）**：成本 = GameData 的
 *   **静态卡面费**；对手手牌附着 202（费用降低）/206（赋能改任意骰）因隐藏信息
 *   **物理不可见**，机械上读不到；行动级 deduct（`modifyAction*`，逐动作瞬时求值）
 *   同样在静态侧不可知——两类一律不计。因此对手存在这两类减费时，
 *   `burstReady` / `burstP` / `lethal` / `lethalP` 是**下偏估计**（真实可达性只会
 *   更高）——与上面「上界/概率估计」的口径**方向相反**，必须显式声明：读
 *   `burstReady=false` / `lethal=false` / `burstP=0` / `lethalP=0` 时不得当作
 *   「对手一定做不到」的硬否证，只有 `true` / 正值可直接采信。（同一原因，
 *   `maxDamage` / `maxDamageAfterSwitch` 的 `totalDice` 可达性过滤也只在下偏方向：
 *   被费用门槛挡掉的技能在对手有减费时仍可能打出。）
 * - **可见减费源下界修正（2026-09-19 P4-e2 实装，行为变化）**：在 e1 口径之上，
 *   对手**可见**板面实体（支援 / 战斗状态 / 未阵亡角色的附着实体——装备与角色状态）
 *   里，经 card-face 证据表（c1 的 `costModsOf(id)?.deducts === true`）识别出且
 *   **当前可用**的 deduct 源，每源把技能 `totalDice` 门槛下调 1（`visibleDeductAdjust`）。
 *   口径边界（全部机械可判、宁保守）：
 *   ① 只降总费门槛，**不下调元素费要求** ⇒ 概率类字段仅在「总费由不可付翻为可付」
 *      时变化，方向仍偏保守；
 *   ② 三类「条件性」正证据任一命中即**不计**：次数池（`.usage(N)`）、可见变量池
 *      （材料/进度/层数，`variableName`）、本回合限次计数（`hasUsagePerRound === true`，
 *      core io.ts 自报）——材料是否够、每回合次数是否还有效无法机械判定；
 *   ③ 该 −1 是「该源至少能减 1 费」的粗粒度假设（不区分减免作用于哪种骰 / 哪类技能），
 *      故读数不再严格是下界：个别情形可能略高（如源只减某元素而技能不吃该元素；
 *      或每回合限次源本回合已用尽但引擎只报 `hasUsagePerRound=false`、与「无计数器」
 *      不可区分 ⇒ 被当作恒常计入）。**残余下偏仍在**（不可见附着 + 行动级 deduct +
 *      上述三类排除），`false` / `0` 依旧不得当硬否证。
 *   判据细节见 `visibleDeductAdjust` 头注；口径见
 *   docs/oracle-free-harness-metrics.md §3.4 / §10.20，方案见
 *   docs/plans/2026-09-19-cost-modification-transmission-plan.md §2.2(e)。
 * - **可见增伤源按伤害实例计入上界（2026-09-19 P1-6 实装 + P2-6 修正）**：与 e2 **同一来源面**
 *   （`visibleBoardEntities`：对手支援 / 战斗状态 / 未阵亡角色的附着实体），经
 *   card-face 事实表（P0-2 的 `cardFace.get(id)?.bonusDamage`，即该定义
 *   `.increaseDamage(N)` 的字面量**上界**，条件分支取 max）识别出的增伤源，每源把
 *   伤害上界上调 N（`visibleBonusDamage`）。此前只计 `.damage()` 字面量 ⇒ 读数是
 *   **未声明的低估**（116 草原核 +2 / 117 激化领域 +1 / 武器与状态增伤一类）。
 *   判据与 e2 **方向相反**：e2 的排除（次数池 / 可见变量池 / 每回合限次）服务的是
 *   「不得高估对手**资源**」；本项是上界修正，「低估对手**伤害**」才是危险方向 ⇒
 *   条件性增伤源**一律计入**（宁可略高，保住上界语义），只剔除阵亡角色附着
 *   （实体已随角色离场）。非字面量（`.increaseDamage(<表达式>)`）不落键 ⇒
 *   undefined = 静态不可得，**不是** 0 的反证；同一 defId 多份实体各计一次
 *   （线性叠加，不设上限；该源本次是否真能触发不区分——粗粒度上界假设）。
 *   读数随动：`maxDamage` / `maxDamageAfterSwitch` / `lethal` / `lethalP` 全部抬高
 *   （`lethal` 只会更可能为 true）；`burstReady` / `burstP` 是支付类字段，不受影响。
 *   **残余低估仍在**：对手手牌增伤牌（隐藏）、我方出战位上的「受到伤害 +N」
 *   （如 301206 失冕的宝冠，本批来源面只覆盖对手可见实体）、行动级增伤不可见。
 *   判据细节见 `visibleBonusDamage` 头注。
 *   **P2-6（2026-09-19）按实例计**：`maxDamage` / `maxDamageAfterSwitch` / `lethal` /
 *   `lethalP` 的伤害上界 = Σ段 + **实例数 × bonusDamage** + 主目标反应——增伤源对
 *   **每个伤害实例**各结算一次（合成例 `.damage(2)+.damage(1)` + 可见增伤 3：
 *   真上界 9，旧口径只加一次得 6）。实例数取卡面事实表的字面量段数（P0-1 起含闭包内
 *   字面量），表查不到时回落源码伤害表形态；**prepared 后续技能是另一个 defId、不并入**
 *   ——这正是报告 F7 的「跨行动不并」限定（早柚 E 与风风轮舞踢分属两次行动）。
 * - additionalDamage（技能块内第二段起的 .damage 调用）全部计入上界，
 *   其中可能含对后台/对自己的伤害——高估方向，防御语义下可接受。
 * - **多步威胁上界（L1-8，2026-10-09 实装）**：`maxDamageAfterSwitch` 只覆盖"换人 + 技能"
 *   两动。新增槽位字段 `maxDamageWithinActions.<N>`（N ∈ 1..{@link MAX_THREAT_ACTIONS}）
 *   给出 **N 个动作**内的同一口径上界：N−1 次换人（各 1 骰慢速行动）+ 1 次技能。
 *   - N=1 与 `maxDamage` **同一调用**（逐位相等）；N=2 与 `maxDamageAfterSwitch` 同一候选
 *     面与同一骰预算（逐位相等，`maxDamageAfterSwitch` 即该槽位的委托调用）；N=3 起候选
 *     行动者放开到**全部存活角色**（两次换人后可换出再换回，落点不受限）。
 *   - 口径不变：仍是**上界**（骰面全可用 + 可见增伤源按实例计入）；换人费用不做 deduct
 *     修正（与 `maxDamageAfterSwitch` 一致）。**残余下偏仍在**：对手手牌增伤/减费不可见、
 *     下回合重掷的新骰面不计（预算沿用**当前**剩余骰数）。
 * - **手牌后验腿（L1-8，2026-10-09 实装）**：`lethalPPost` / `burstPPost` 把上面
 *   `lethalP` / `burstP` 的**静态**骰面支付概率（`binomialTail(diceTotal, P_ELEMENT_OR_OMNI, k)`）
 *   与 L1-2 的对手手牌后验（`opp-estimate.ts` 快照，走 `opp.threat.*` 求值的可选入参）融合：
 *   - **支付腿（概率或）**：`pay ⊕ diceFix = pay + (1−pay)·opp.estimate.response.diceFix`
 *     （`diceFix` = 对手手牌握有改骰/产骰牌的后验概率）。**只上调、不下调**：静态字段是
 *     文档在案的下偏估计（不可见减费/赋能源），后验腿据此回到上界一侧 ⇒
 *     `*Post ≥ 静态值` 恒成立；故**不用**乘法（乘法会把读数推向更低、更不可信的区间）。
 *   - **伤害腿（仅 lethalPPost，概率加权放宽）**：卡面事实表 `bonusDamage`（与可见增伤源
 *     同一证据源）识别出对手**牌表内**的增伤牌，取其后验持有概率 `p` 与最大幅度 `B`；
 *     静态不达标但在 `实例数 × B` 的放宽下可达标的技能按权重 `p` 计入（"对手握有增伤牌"
 *     与"骰面付得起"按独立近似相乘）。
 *   - **硬闸不动**：能量 / 总骰数门槛与静态字段逐字相同（后验只调制**元素骰面**的支付
 *     概率，不解除资源数量闸——产骰牌补齐骰数这一类效应不建模，残余下偏仍在）。
 *   - **回落**：后验不可得（未注入对手牌表 / 旧语料静态回放 / tracker 无数据）⇒ 新字段
 *     **逐位等于**旧静态值；有后验但两条后验腿均为 0 ⇒ 同样逐位相等（真值 0，不是"未知"）。
 *   - **单向可信纪律延续**：`*Post` 仍是估计，`0` 依旧**不得**当作"对手一定做不到"的
 *     硬否证（手牌内容物理不可见、骰面隐藏），只有正值可采信。
 * - 数据不可得（角色不在 GameData、源码目录不可读）时一律返回 undefined
 *   （条件恒假），与 fields.ts 的未知字段惯例一致；绝不抛错。
 */

import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { GameData } from "@gi-tcg/core"
import {
  parseSkillDamageFromSource,
  type SourceDamageInfo,
} from "../../knowledge/character-profiles/source-parser.js"
import { buildCardFaceTable, type CardFaceTable } from "./card-face-table.js"
import { binomialTail, probHoldAtLeastOne, P_ELEMENT_OR_OMNI } from "./dice-prior.js"
import type { OpponentEstimateSnapshot } from "./opp-estimate.js"
import type { PbViewState } from "./fields.js"

/**
 * `maxDamageWithinActions.<N>` 的 N 上界（L1-8）。
 *
 * N = 计入的行动数（N−1 次换人 @1 骰 + 1 次技能）。上界取 3 的理由：三次以上换人纯属
 * 迂回（一次落地任意存活角色的最小换人次数是 2），再高的 N 读数不再增加信息量；域下限
 * N=1 与 `maxDamage` 同义。**域判据单一来源 = 本常量**（fields.ts 的白名单正则与
 * threat.ts 的求值解析共用；validate.ts 无需另设槽位腿——域外 N 在白名单通道即被拒收）。
 */
export const MAX_THREAT_ACTIONS = 3

type PbViewPlayer = PbViewState["player"][number]
type PbViewCharacter = PbViewPlayer["character"][number]

/** shieldTotal 的参数类型别名（fields.ts 的 F3 护盾字段复用同一实现） */
export type ThreatViewPlayer = PbViewPlayer
export type ThreatViewCharacter = PbViewCharacter

// ── 反应加成表 ─────────────────────────────────────────────────────────

/**
 * 反应对主目标伤害的加成，转写自 core 权威实现：
 * - 反应判定表：packages/core/src/base/reaction.ts 的 REACTION_MAP（getReaction）
 *   （core 未从包导出该函数，故转写；改动 core 反应表时需同步此处）
 * - 加成数值：packages/core/src/base/skill.ts 的 increaseDamageByReaction：
 *   融化/蒸发/超载 +2；超导/感电/冻结/结晶/燃烧/绽放/激化 +1；
 *   扩散主目标 +0（1 点溅射给后台角色，不计入出战威胁）。
 * 月反应默认不启用，不计。
 *
 * 键：aura 枚举值（NONE=0 CRYO=1 HYDRO=2 PYRO=3 ELECTRO=4 DENDRO=7 CRYO_DENDRO=113）
 * → 伤害元素（DamageType 1..7）→ 加成。
 */
const REACTION_BONUS: Record<number, Partial<Record<number, number>>> = {
  1: { 2: 1, 3: 2, 4: 1, 6: 1 }, // cryo 附着：冻结/融化/超导/结晶
  2: { 1: 1, 3: 2, 4: 1, 6: 1, 7: 1 }, // hydro：冻结/蒸发/感电/结晶/绽放
  3: { 1: 2, 2: 2, 4: 2, 6: 1, 7: 1 }, // pyro：融化/蒸发/超载/结晶/燃烧
  4: { 1: 1, 2: 1, 3: 2, 6: 1, 7: 1 }, // electro：超导/感电/超载/结晶/激化
  7: { 2: 1, 3: 1, 4: 1 }, // dendro：绽放/燃烧/激化
  113: { 2: 1, 3: 2, 4: 1, 6: 1 }, // cryo_dendro 复合附着
}

/** 技能伤害打在带 aura 的目标上时，主目标伤害的反应加成（物理/穿透/治疗无反应） */
export function reactionBonusOnMainTarget(aura: number, damageType: number): number {
  if (damageType < 1 || damageType > 7) return 0
  return REACTION_BONUS[aura]?.[damageType] ?? 0
}

// ── 技能威胁表（GameData 成本 × 源码静态伤害） ──────────────────────────

export interface ThreatSkillInfo {
  /** 技能 defId（卡面事实表按它取**伤害实例数**；P2-6，2026-09-19） */
  skillDefId: number
  skillType: "normal" | "elemental" | "burst"
  /** 元素费用（需该元素或万能骰支付的部分） */
  elementDice: number
  /** 骰子总费用（元素 + 同色 + 无色） */
  totalDice: number
  /** 能量费用（爆发） */
  energyCost: number
  /** 主伤害类型（DamageType 值） */
  damageType: number
  /** 主伤害 + additionalDamage 合计（上界：含条件增益与对非主目标段） */
  damage: number
  /**
   * **同一次技能结算内的伤害实例数**（P2-6；上界口径）：
   * - 优先取修复后的卡面事实表（`card-face-table.ts` 的 `damage[]` 字面量段数——P0-1
   *   起闭包内字面量也收录，早柚 15074 的 `c.damage(DamageType.Anemo, 2)` 计入）；
   * - 表里查不到该技能、或该技能没有字面量段（纯 dynamic）⇒ 回落源码伤害表
   *   `SourceDamageInfo` 的形态（主段 1 + `additionalDamage.length`）——两次扫描同源，
   *   是忠实的退化（**只在卡面表答不出时**，见 `instancesOf` 头注）。
   *
   * 口径限定（报告 F7）：prepared 后续技能是**另一个 defId**（早柚 15074 vs 15072），
   * 不并入源技能 ⇒ 这里是「**一次行动**内按实例计增伤」的上界，而不是「跨行动求和」。
   * 增伤按实例结算（core `mutator.ts` 对每个伤害实例各派发一次 `increaseSkillDamage`），
   * 故上界 = Σ段 + `damageInstances × bonusDamage` + 主目标反应。
   */
  damageInstances: number
}

// core 内部 cost map 键（typings common_enums 的 DiceType）：
// Void=0、元素 1..7、Aligned(同色)=8、Energy=9、Legend=10（秘传，骰子付不了）
const COST_VOID = 0
const COST_ALIGNED = 8
const COST_ENERGY = 9

function extractThreatCost(requiredCost: ReadonlyMap<number, number>): {
  elementDice: number
  totalDice: number
  energyCost: number
} {
  let elementDice = 0
  let otherDice = 0
  let energyCost = 0
  for (const [diceType, count] of requiredCost) {
    if (diceType === COST_ENERGY) energyCost += count
    else if (diceType >= 1 && diceType <= 7) elementDice += count
    else if (diceType === COST_VOID || diceType === COST_ALIGNED) otherDice += count
    // Legend 等非常规费用：骰子付不了，不计（此类技能天然进不了上界，属保守方向）
  }
  return { elementDice, totalDice: elementDice + otherDice, energyCost }
}

/** 从 GameData + 源码伤害表构建单个角色的威胁画像；角色不存在时返回 undefined */
export function buildThreatProfile(
  gameData: GameData,
  damageMap: ReadonlyMap<number, SourceDamageInfo>,
  charDefId: number,
): ThreatSkillInfo[] | undefined {
  const charDef = gameData.characters?.get(charDefId)
  if (!charDef) return undefined
  const out: ThreatSkillInfo[] = []
  for (const skillDef of charDef.skills) {
    // 真实 GameData 形状（core base/skill.ts 的 InitiativeSkillDefinition）：
    // skillType 在技能定义顶层，requiredCost 在 initiativeSkillConfig 内。
    const sd = skillDef as unknown as {
      skillType?: string
      initiativeSkillConfig?: { requiredCost: ReadonlyMap<number, number> }
    }
    const cfg = sd.initiativeSkillConfig
    if (!cfg) continue // 被动技能
    const t = sd.skillType
    if (t !== "normal" && t !== "elemental" && t !== "burst") continue // technique 不经 useSkill
    const cost = extractThreatCost(cfg.requiredCost)
    const dmg = damageMap.get(skillDef.id)
    const main = dmg?.mainDamageValue ?? 0
    const additional = dmg?.additionalDamage ?? []
    out.push({
      skillDefId: skillDef.id,
      skillType: t,
      ...cost,
      damageType: dmg?.mainDamageType ?? 0,
      damage: main + additional.reduce((s, d) => s + d.value, 0),
      // 源码伤害表形态（退化基线）：主段（非零时算 1 个实例）+ 每个 additionalDamage 段
      damageInstances: (main > 0 ? 1 : 0) + additional.length,
    })
  }
  return out
}

// ── 源码伤害表懒加载（同步读 @gi-tcg/data 源码，沿用 character-skill-profiles 的先例） ──

const ELEMENT_DIRS = ["anemo", "cryo", "dendro", "electro", "geo", "hydro", "pyro"]

let _damageCache: Map<number, SourceDamageInfo> | null = null

/** 懒加载并缓存全技能伤害表；目录不可读（如 dist 环境）时返回空表（威胁字段降级 undefined） */
export function loadSkillDamageMap(): Map<number, SourceDamageInfo> {
  if (_damageCache) return _damageCache
  const map = new Map<number, SourceDamageInfo>()
  try {
    // plan-oneshot/ → runtime → src → gi-agent → packages → data/src/characters
    const charsDir = join(import.meta.dirname, "..", "..", "..", "..", "data", "src", "characters")
    for (const elem of ELEMENT_DIRS) {
      let files: string[]
      try {
        files = readdirSync(join(charsDir, elem)).filter((f) => f.endsWith(".ts"))
      } catch {
        continue
      }
      for (const f of files) {
        try {
          const content = readFileSync(join(charsDir, elem, f), "utf-8")
          for (const [skillId, info] of parseSkillDamageFromSource(content)) {
            map.set(skillId, info)
          }
        } catch { /* 单文件解析失败跳过，不阻断 */ }
      }
    }
  } catch { /* 目录不存在 → 空表 */ }
  _damageCache = map
  return map
}

// GameData → damageMap → (charDefId → profile) 缓存
const _profileCache = new WeakMap<GameData, WeakMap<object, Map<number, ThreatSkillInfo[] | undefined>>>()

function threatProfileOf(
  gameData: GameData,
  damageMap: ReadonlyMap<number, SourceDamageInfo>,
  charDefId: number,
): ThreatSkillInfo[] | undefined {
  let perData = _profileCache.get(gameData)
  if (!perData) {
    perData = new WeakMap()
    _profileCache.set(gameData, perData)
  }
  let perMap = perData.get(damageMap)
  if (!perMap) {
    perMap = new Map()
    perData.set(damageMap, perMap)
  }
  if (!perMap.has(charDefId)) {
    perMap.set(charDefId, buildThreatProfile(gameData, damageMap, charDefId))
  }
  return perMap.get(charDefId)
}

// ── 对手可见减费源（e2，2026-09-19 P4） ────────────────────────────────

type PbViewEntity = PbViewPlayer["support"][number]

/**
 * 对手**可见**板面实体 = 减费来源面（e2 `visibleDeductAdjust`）与增伤来源面
 * （P1-6 `visibleBonusDamage`）**共用**的同一实体面：支援（`support`）/
 * 战斗状态（`combatStatus`）/ 未阵亡角色的附着实体（`character[].entity`，
 * pb 不区分装备与角色状态，两者都可见）。
 *
 * 不覆盖（物理上读不到或静态不可知）：
 * - 对手手牌附着 202/206：`hide=true` 时对手 `handCard[].attachment` 整体为 `[]`；
 * - 行动级 deduct（`modifyAction*`）：逐动作瞬时求值，不落在任何实体上；
 * - 召唤物：本批（按方案 §2.2(e)）不在来源面内。
 */
function visibleBoardEntities(opponent: PbViewPlayer): PbViewEntity[] {
  const out: PbViewEntity[] = []
  for (const e of opponent.support ?? []) out.push(e)
  for (const e of opponent.combatStatus ?? []) out.push(e)
  for (const c of opponent.character) {
    if (c.defeated) continue // 阵亡角色的附着实体已随角色离场，不计
    for (const e of c.entity ?? []) out.push(e)
  }
  return out
}

let _faceTableCache: CardFaceTable | null = null

/**
 * 默认卡面事实表（懒建；card-face-table 内部按 srcDir×gameVersion 缓存整表）。
 * data 源码不可得（打包/dist 环境）时返回空表 ⇒ `costModsOf` 恒 undefined ⇒
 * 修正恒 0（与 e1 旧行为一致）。
 */
function defaultFaceTable(): CardFaceTable {
  if (_faceTableCache === null) _faceTableCache = buildCardFaceTable()
  return _faceTableCache
}

/**
 * e2 的 `totalDice` 下界修正量 = 对手**当前可用**的可见 deduct 源个数（每源 1）。
 *
 * 恒常性/可用性判据（全部机械可判；任一「条件性」正证据命中即不计，宁保守）：
 * 1. 实体在可见板面上（`visibleBoardEntities`）；
 * 2. c1 证据：`cardFace.costModsOf?.(defId)?.deducts === true`（块内出现 deduct 调用）。
 *    卡面表未实现该可选方法、未知 defId、或表缺失 ⇒ 全部按「无证据」处理 ⇒ 返回 0
 *    （旧行为逐字节一致）；
 * 3. 无次数池：`cardFace.get(defId)?.usage === undefined`——`.usage(N)` 是「打一次少
 *    一次」的计数池，能否覆盖本次技能无法机械判定；
 * 4. 无材料/进度/层数池：实体 `variableName === undefined`——`.variable()` 默认可见
 *    （core builder/entity.ts:424），带可见变量即「材料/进度不足」类不可判定源；
 * 5. 非本回合限次源：实体 `hasUsagePerRound !== true`——core io.ts:492 由
 *    `usagePerRound` 变量（>0）自报「本回合还有次数」，即存在每回合限次机制的正证据
 *    （方案明示「每回合 1 次」类条件性 deduct 不修正）。**已知外溢**：引擎只暴露这一个
 *    布尔，`false` 同时覆盖「无计数器」与「本回合已用尽」⇒ 已耗尽的每回合源会被当作
 *    恒常计入（≤1/源的上偏风险，见文件头注 ③）。消掉它需要 c1 证据补「定义是否含
 *    每回合限次」静态位（card-face-table 不在本批修改面内）。
 *
 * 同一 defId 的多份实体各计一次（两个同类源确实各减一次）。返回值线性叠加到
 * 技能总费门槛上（不设上限；概率类字段只因此改变「可付/不可付」判定，元素费
 * 要求见文件头注 ①）。
 */
export function visibleDeductAdjust(opponent: PbViewPlayer, cardFace?: CardFaceTable): number {
  const entities = visibleBoardEntities(opponent)
  if (entities.length === 0) return 0 // 纯成本：无可见实体时不建表
  const table = cardFace ?? defaultFaceTable()
  const costModsOf = table.costModsOf?.bind(table)
  if (!costModsOf) return 0
  let adjust = 0
  for (const e of entities) {
    if (e.variableName !== undefined) continue
    if (e.hasUsagePerRound === true) continue
    if (costModsOf(e.definitionId)?.deducts !== true) continue
    if (table.get(e.definitionId)?.usage !== undefined) continue
    adjust++
  }
  return adjust
}

// ── 对手可见增伤源上界修正（P1-6，2026-09-19） ──────────────────────────

/**
 * P1-6 的伤害**上界**修正量 = 对手可见板面增伤源的字面量幅度之和。
 *
 * 这是 e2 `visibleDeductAdjust` 的**伤害镜像**：同一来源面（`visibleBoardEntities`，
 * 阵亡角色附着同样剔除），但**判据方向相反**。
 *
 * 判据（与 e2 逐条对照）：
 * 1. 实体在可见板面上（`visibleBoardEntities`；阵亡角色的附着实体不计）；
 * 2. 证据：`cardFace.get(defId)?.bonusDamage` 为数值——card-face-table 只在该定义块内
 *    出现**整数字面量** `.increaseDamage(N)` 时落键（条件分支取 max），非字面量
 *    （`.increaseDamage(c.getVariable("layer"))` 一类）不落键 ⇒ undefined。表缺失
 *    （dist 环境）/ 未知 defId / 无增伤字面量 ⇒ 全部按「无证据」处理 ⇒ 返回 0
 *    （旧行为逐字节一致）；
 * 3. **不做条件性排除**：e2 为「不得高估对手资源」剔除次数池（`.usage(N)`）/ 可见
 *    变量池（实体 `variableName`）/ 每回合限次（`hasUsagePerRound === true`）；
 *    本项服务的是「不得低估对手伤害」的**上界**语义 ⇒ 三类条件性源**全部计入**
 *    （宁可略高）。对照：111111 寒烈的惩裁（`.usage(2)` + `.increaseDamage(1)`）
 *    在 e2 计入 0、在本项计入 1。
 * 4. 同一 defId 的多份实体各计一次（两个同类源确实各加一次），返回值线性叠加。
 *
 * 已知粗粒度（与 e2 的「每源至少 −1」同族）：不区分该增伤源作用于哪种伤害类型 /
 * 哪类技能 / 本次是否仍可用次数（`.usage` 已耗尽时引擎只报 `usage` 变量、本批不读），
 * 也不区分「增伤只对后台/自己」——个别情形可能略高。方向即上界，不构成下偏。
 */
export function visibleBonusDamage(opponent: PbViewPlayer, cardFace?: CardFaceTable): number {
  const entities = visibleBoardEntities(opponent)
  if (entities.length === 0) return 0 // 纯伤害：无可见实体时不建表
  const table = cardFace ?? defaultFaceTable()
  let bonus = 0
  for (const e of entities) {
    const b = table.get(e.definitionId)?.bonusDamage
    if (typeof b === "number") bonus += b
  }
  return bonus
}

// ── 字段求值 ───────────────────────────────────────────────────────────

/**
 * 技能的**伤害实例数**（P2-6 上界口径）。
 *
 * 取数序：**卡面事实表优先**——它给出该技能块内的字面量段数（P0-1 起闭包内字面量也
 * 收录，是修复后的扫描面），有 ≥1 段即采信；表里查不到该技能、或该技能没有字面量段
 * （纯 dynamic）⇒ 回落 `ThreatSkillInfo.damageInstances`（源码伤害表的主段 +
 * additionalDamage 形态）。
 *
 * 为什么不做 `max(两者)`：源码伤害表（`source-parser.ts`）是**更旧、更懒**的扫描
 * （`/skill\((\d+)\)\s*([\s\S]*?)\.done\(\)/` 的懒匹配会吞到下一个定义，见审计报告
 * F9b），实测会在只造成一段伤害的技能上多报 `additionalDamage`（如诺艾尔爆发 16023
 * 实为单段岩伤 4，伤害表却报 4 + 附加 1）；`max` 会把这种**扫描伪影**抬进上界。
 * 卡面表是新口径的唯一真值源，故只在它答不出时退化。
 */
function instancesOf(s: ThreatSkillInfo, cardFace?: CardFaceTable): number {
  const segments = cardFace?.get(s.skillDefId)?.damage.filter((d) => d.endPhase !== true).length ?? 0
  return segments > 0 ? segments : s.damageInstances
}

/**
 * 单角色在 diceBudget 上限内（假设骰面全可用）一动对主目标的最大伤害
 * （含反应加成 + 对手可见增伤源上界 `bonusDamage`）。
 *
 * **按伤害实例计增伤（P2-6，2026-09-19）**：增伤源（武器/状态/`increaseSkillDamage`）
 * 在 core 里对**每个伤害实例**各触发一次，故上界 = Σ段 + `实例数 × bonusDamage`
 * + 主目标反应加成。旧口径（每技能只加一次 bonus）在多段技能上系统性低估
 * （合成例 `.damage(2)+.damage(1)` + 可见增伤 3：真上界 9，旧读数 6）。
 * `bonusDamage` 与角色无关（来源在对手板面上），因此每个候选角色同等抬高。
 */
function maxSkillDamage(
  skills: readonly ThreatSkillInfo[],
  energy: number,
  diceBudget: number,
  aura: number,
  bonusDamage = 0,
  cardFace?: CardFaceTable,
): number {
  let max = 0
  for (const s of skills) {
    if (s.totalDice > diceBudget) continue
    if (s.energyCost > energy) continue
    max = Math.max(max, s.damage + instancesOf(s, cardFace) * bonusDamage + reactionBonusOnMainTarget(aura, s.damageType))
  }
  return max
}

/**
 * 可见护盾合计：出战角色实体 + 玩家战斗状态中带 shield 变量的实体（减伤类状态不计）。
 * 导出供 fields.ts 的 F3 字段 `<side>.active.shield` 复用（同一口径，单点实现）。
 */
export function shieldTotal(self: ThreatViewPlayer, selfActive: ThreatViewCharacter): number {
  let sum = 0
  for (const e of selfActive.entity ?? []) sum += e.shield ?? 0
  for (const e of self.combatStatus ?? []) sum += e.shield ?? 0
  return sum
}

// ── L1-8：多步威胁上界 ──────────────────────────────────────────────────

/**
 * L1-8 多步威胁上界：对手在 **N 个动作**内（N−1 次换人 @1 骰慢速行动 + 1 次技能）
 * 对主目标的最大伤害（同 `maxSkillDamage` 口径：Σ段 + 实例数 × 可见增伤上界 + 反应加成）。
 *
 * 候选行动者面（机械判据，与 `maxDamageAfterSwitch` 对齐——它就是 N=2 的委托调用）：
 * - N = 1：只有当前出战角色（= `maxDamage` 的同一调用，逐位相等）；
 * - N = 2：仅**存活后台**角色（1 次换人后出战者只能是后台角色）；
 * - N ≥ 3：全部存活角色（2 次换人后落点任意，含换出去再换回来）。
 *
 * 骰预算 = `diceBudget − (N−1)`（换人各 1 骰；与 `maxDamageAfterSwitch` 的
 * 「切人自身的费用不做 deduct 修正」同口径）；能量按候选角色自身读（换人不改能量）。
 * 无候选角色（全部阵亡 / N=2 且无后台）⇒ 0（与 `maxDamageAfterSwitch` 的既有读数一致）。
 */
function maxDamageWithinActions(
  actions: number,
  opponent: PbViewPlayer,
  oppActive: PbViewCharacter,
  gameData: GameData,
  damageMap: ReadonlyMap<number, SourceDamageInfo>,
  diceBudget: number,
  aura: number,
  bonusDamage: number,
  cardFace?: CardFaceTable,
): number {
  const budget = diceBudget - (actions - 1)
  let max = 0
  for (const c of opponent.character) {
    if (c.defeated) continue
    if (actions <= 1 && c.id !== oppActive.id) continue
    if (actions === 2 && c.id === oppActive.id) continue
    const p = threatProfileOf(gameData, damageMap, c.definitionId)
    if (!p) continue
    max = Math.max(max, maxSkillDamage(p, c.energy, budget, aura, bonusDamage, cardFace))
  }
  return max
}

// ── L1-8：手牌后验腿（opp-estimate 快照融合） ────────────────────────────

/** 概率千分位取整（与静态 lethalP/burstP 的输出口径同源，单点实现） */
function round3(p: number): number {
  return Math.round(p * 1000) / 1000
}

/**
 * 支付腿：静态支付概率 `pay` 与「手牌握有改骰/产骰牌」的后验 `diceFix` 做**概率或**
 * `pay + (1−pay)·diceFix`。
 *
 * 方向纪律（文件头"手牌后验腿"）：静态字段是文档在案的下偏估计（对手手牌附着 202 减费 /
 * 206 赋能改任意骰 / 行动级 deduct 物理不可见），后验腿**只上调**、把读数拉回上界一侧 ⇒
 * `*Post ≥ 静态值` 恒成立。粗粒度假设：握有改骰/产骰牌即"能补齐支付"（宁可略高）。
 * `diceFix ≤ 0` 时**逐位**返回 `pay`（无后验腿 ⇒ 与静态值完全相等，测试钉住）。
 */
function payWithPosterior(pay: number, diceFix: number): number {
  if (diceFix <= 0) return pay
  const p = Math.min(1, diceFix)
  const v = pay + (1 - pay) * p
  return v > 1 ? 1 : v
}

/**
 * 伤害腿（lethalPPost 用）：对手**当前手牌**至少握有一张「卡面增伤牌」的概率 `p`
 * 与该类牌增伤幅度上界 `bonus`。
 *
 * 候选面 = 后验快照的 `remainingCopies`（对手牌表逐 defId 剩余副本，已按公开揭示逐副本
 * 扣减）∩ 卡面事实表 `bonusDamage`（`.increaseDamage(N)` 字面量上界——与
 * `visibleBonusDamage` **同一证据源**；非字面量不落键 ⇒ 静态不可得，不是 0 的反证）。
 * 概率 = `1 − Π(1 − p_i)`，`p_i = probHoldAtLeastOne(unseen, handCount, 剩余副本)`
 * （超几何，与 `opp.estimate.holdP` 逐字同口径）。
 *
 * 为什么用补集连乘而不是桶内 `max`（对照 opp-estimate 的 `bucketOf`）：手牌是无放回抽样
 * ⇒ 各卡事件负相关 ⇒ 真实并集 ≤ 补集连乘，连乘是并集的**上界**，方向与服务"不得低估
 * 对手手牌"的上界纪律一致。
 *
 * `bonus` = 候选牌里最大的字面量增伤幅度（按实例结算的幅度），只在 `p_i > 0` 的牌上取
 * ——剩余 0 副本（= 物理上握不到）的牌不抬高放宽幅度。
 */
function posteriorHandDamage(
  posterior: OpponentEstimateSnapshot,
  handCount: number,
  cardFace: CardFaceTable,
): { p: number; bonus: number } {
  let miss = 1
  let hit = false
  let bonus = 0
  for (const [defId, copies] of posterior.remainingCopies) {
    const b = cardFace.get(defId)?.bonusDamage
    if (typeof b !== "number" || b <= 0) continue
    const p = probHoldAtLeastOne(posterior.unseen, handCount, copies)
    if (p <= 0) continue
    miss *= 1 - p
    hit = true
    if (b > bonus) bonus = b
  }
  return { p: hit ? 1 - miss : 0, bonus }
}

/**
 * burstP 的静态内核（硬闸 + 元素骰二项尾）：`undefined` = 该角色没有爆发技能；
 * 能量不满 / 总骰数不够 ⇒ `{ gate: false, p: 0 }`（**硬闸**，后验腿不解除，见文件头）。
 * 返回**未取整**概率。
 */
function burstStatic(
  skills: readonly ThreatSkillInfo[],
  activeEnergy: number,
  diceBudget: number,
  diceTotal: number,
): { gate: boolean; p: number } | undefined {
  const burst = skills.find((s) => s.skillType === "burst")
  if (!burst) return undefined
  if (activeEnergy < burst.energyCost || diceBudget < burst.totalDice) return { gate: false, p: 0 }
  return { gate: true, p: binomialTail(diceTotal, P_ELEMENT_OR_OMNI, burst.elementDice) }
}

/**
 * lethalP 的静态内核：逐个技能判"伤害上界 ≥ 需斩杀的有效生命"，达标技能里取最大支付概率
 * （元素骰二项尾）。无达标技能 ⇒ 0（"估不出来"才是 undefined，见调用点的数据闸）。
 * 返回**未取整**概率。
 */
function lethalStatic(
  skills: readonly ThreatSkillInfo[],
  activeEnergy: number,
  diceBudget: number,
  diceTotal: number,
  need: number,
  aura: number,
  bonusDamage: number,
  cardFace?: CardFaceTable,
): number {
  let max = 0
  for (const s of skills) {
    if (s.damage + instancesOf(s, cardFace) * bonusDamage + reactionBonusOnMainTarget(aura, s.damageType) < need) continue
    if (s.energyCost > activeEnergy) continue
    if (s.totalDice > diceBudget) continue
    max = Math.max(max, binomialTail(diceTotal, P_ELEMENT_OR_OMNI, s.elementDice))
  }
  return max
}

/**
 * 求值 opp.threat.* 字段（名字不带前缀，如 "maxDamage"）。
 * 未知名字或引用对象不存在时返回 undefined（条件恒假）。
 * damageMap 缺省为懒加载的源码伤害表；测试可注入假表。
 * cardFace 缺省为懒建的 card-face 事实表（对手有可见板面实体时才建；e2 减费下界
 * 修正与 P1-6 增伤上界修正共用同一张表）。
 * posterior（L1-8，可选）= opp-estimate.ts 的对手手牌后验快照，仅供 `lethalPPost` /
 * `burstPPost` 使用；**缺省 = 后验不可得 ⇒ 这两个字段逐位回落静态值**（旧语料静态回放、
 * 未注入对手牌表的臂）。其余字段与旧字段一律忽略它（跨代可比性硬约束）。
 */
export function resolveThreatField(
  name: string,
  self: PbViewPlayer,
  opponent: PbViewPlayer,
  gameData: GameData,
  damageMap: ReadonlyMap<number, SourceDamageInfo> = loadSkillDamageMap(),
  cardFace?: CardFaceTable,
  posterior?: OpponentEstimateSnapshot,
): number | boolean | undefined {
  const oppActive = opponent.character.find((c) => c.id === opponent.activeCharacterId)
  const selfActive = self.character.find((c) => c.id === self.activeCharacterId)
  if (!oppActive || !selfActive) return undefined
  const profile = threatProfileOf(gameData, damageMap, oppActive.definitionId)
  if (!profile) return undefined
  const diceTotal = opponent.dice.length
  const aura = selfActive.aura
  const hasDamageData = damageMap.size > 0
  // e2：可见 deduct 源下界修正——等价于可用骰数下界（只降总费门槛，不动元素费）
  const costAdjust = visibleDeductAdjust(opponent, cardFace)
  const diceBudget = diceTotal + costAdjust
  // P1-6：可见增伤源上界修正——抬高伤害读数（方向与上面相反；支付类字段不受影响）
  const bonusDamage = visibleBonusDamage(opponent, cardFace)

  // L1-8 多步上界（槽位字段，故不走 switch）：`maxDamageWithinActions.<N>`。
  // 域外 N（白名单已在该通道拒收，这里是防御性复检）⇒ undefined（条件恒假）。
  const within = /^maxDamageWithinActions\.(\d+)$/.exec(name)
  if (within) {
    const actions = Number(within[1])
    if (!Number.isInteger(actions) || actions < 1 || actions > MAX_THREAT_ACTIONS) return undefined
    if (!hasDamageData) return undefined
    return maxDamageWithinActions(
      actions, opponent, oppActive, gameData, damageMap, diceBudget, aura, bonusDamage, cardFace,
    )
  }

  switch (name) {
    case "maxDamage":
      return hasDamageData
        ? maxSkillDamage(profile, oppActive.energy, diceBudget, aura, bonusDamage, cardFace)
        : undefined
    case "lethal": {
      if (!hasDamageData) return undefined
      return maxSkillDamage(profile, oppActive.energy, diceBudget, aura, bonusDamage, cardFace)
        >= selfActive.health + shieldTotal(self, selfActive)
    }
    case "lethalP": {
      // 斩杀概率：逐个技能判"伤害+反应加成 ≥ 当前有效生命（HP+可见护盾）"，
      // 达标技能的支付概率（同 burstP 口径的二项尾；elementDice=0 时恒 1）取最大。
      // 无达标技能返回 0（而非 undefined）——"估不出来"才 undefined（伤害表空）。
      // e2：总费门槛用 diceBudget（含可见 deduct 源的 −1/源修正）；元素费要求不随
      // 修正下降 ⇒ 新翻为可付的技能若仍缺元素骰，尾概率可以仍为 0（保守方向）。
      // P1-6：达标线用「伤害 + 可见增伤源上界」（独立于 maxDamage 的逐技能路径，
      // 必须与 maxDamage / lethal 同步抬高，否则同一技能在 lethal=true 时仍不进斩杀池）。
      if (!hasDamageData) return undefined
      const need = selfActive.health + shieldTotal(self, selfActive)
      return round3(lethalStatic(profile, oppActive.energy, diceBudget, diceTotal, need, aura, bonusDamage, cardFace))
    }
    case "lethalPPost": {
      // L1-8 后验腿：静态内核之上融合手牌后验（文件头"手牌后验腿"）。
      // ① 伤害腿：静态不达标但「伤害 + 实例数 × 手牌增伤牌幅度上界」可达标的技能，
      //    按对手握有该增伤牌的后验概率 p 权重计入；
      // ② 支付腿：所有候选技能的支付概率与"握有改骰/产骰牌"的后验做概率或。
      // 后验不可得 ⇒ 直接取静态内核（**逐位**等于 lethalP：两次 round3 是恒等）。
      if (!hasDamageData) return undefined
      const need = selfActive.health + shieldTotal(self, selfActive)
      const base = lethalStatic(profile, oppActive.energy, diceBudget, diceTotal, need, aura, bonusDamage, cardFace)
      if (posterior === undefined) return round3(base)
      const hand = posteriorHandDamage(posterior, opponent.handCard.length, cardFace ?? defaultFaceTable())
      const diceFix = posterior.response.diceFix
      let max = 0
      for (const s of profile) {
        if (s.energyCost > oppActive.energy) continue
        if (s.totalDice > diceBudget) continue
        const instances = instancesOf(s, cardFace)
        const dmg = s.damage + instances * bonusDamage + reactionBonusOnMainTarget(aura, s.damageType)
        let weight: number
        if (dmg >= need) weight = 1
        else if (hand.p > 0 && dmg + instances * hand.bonus >= need) weight = hand.p
        else continue
        max = Math.max(max, weight * payWithPosterior(binomialTail(diceTotal, P_ELEMENT_OR_OMNI, s.elementDice), diceFix))
      }
      return round3(max)
    }
    case "burstReady": {
      const burst = profile.find((s) => s.skillType === "burst")
      if (!burst) return undefined
      return oppActive.energy >= burst.energyCost && diceBudget >= burst.totalDice
    }
    case "burstP": {
      // 对手骰面隐藏：按"剩余 n 骰中元素+万能 ≥ 元素费"的二项尾概率估计。
      // 简化口径（文档注明）：剩余骰视为独立均匀（不条件于已消耗骰面的信息）；
      // 同色/无色费只计入 totalDice 门槛，不按同色概率细估。
      // e2：门槛用 diceBudget；元素费要求同 lethalP 不随修正下降（保守）。
      const r = burstStatic(profile, oppActive.energy, diceBudget, diceTotal)
      return r === undefined ? undefined : round3(r.p)
    }
    case "burstPPost": {
      // L1-8 后验腿：硬闸（能量 / 总骰数）与静态 burstP 逐字相同、**不**由后验解除
      // （`gate: false` 直接给静态读数 0）；只把元素骰面的支付概率与"握有改骰/产骰牌"
      // 的后验做概率或（只上调）。后验不可得 ⇒ 逐位回落静态值。
      const r = burstStatic(profile, oppActive.energy, diceBudget, diceTotal)
      if (r === undefined) return undefined
      if (!r.gate || posterior === undefined) return round3(r.p)
      return round3(payWithPosterior(r.p, posterior.response.diceFix))
    }
    case "maxDamageAfterSwitch": {
      // 切人（1 骰慢速行动）+ 技能的两动上界；无存活后台角色时为 0
      // （切人自身的费用不做 deduct 修正——修正只作用于技能总费门槛）
      // P1-6：增伤源在对手板面上、与谁出战无关 ⇒ 每个候选角色同等抬高。
      // L1-8：本字段即槽位字段 `maxDamageWithinActions.2` 的委托调用（同一函数 ⇒ 逐位相等）。
      if (!hasDamageData) return undefined
      return maxDamageWithinActions(2, opponent, oppActive, gameData, damageMap, diceBudget, aura, bonusDamage, cardFace)
    }
    default:
      return undefined
  }
}
