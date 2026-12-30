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
 * viewer.js — 赛前决策树（GamePlanV1）HTML 可视化前端。
 *
 * 纯静态：数据由 build-manifest.mjs 生成 manifest.json / names.json /
 * share-id.json，本模块按需 fetch 被选中那一棵树的 plan JSON 原文。
 * 因此新增产物后重跑一次 build-manifest.mjs 即可，不必重新打包前端。
 *
 * 可读性上的四个核心转换：
 *  1. 结构 → 树：opening / phases / rules / fallback 各自成节点，规则链用
 *     序号脊柱表达「自上而下、首个全真者胜出」；
 *  2. 机器字段 → 人话：`self.active.hp <= 7` → 「我方出战 HP ≤ 7」，
 *     `card_def_id: 331102` → 「粉碎之冰」；
 *  3. 各代 → 变化：**从 r1 起自动对比上一代**（rN ← r(N-1)），四级匹配把「同一条规则
 *     被改写」识别为一条 modified（而不是删一条 + 加一条），并给出条件集合差、
 *     then 字段级旧→新与旧理由；另有代际时间线一次看完 r0→r1→…→rN 的演化；
 *  4. 单树 → 实际生效链：复刻 rule-chain.ts 的层主序（Single 整体前置 + General，
 *     层内 phase 规则前置 global，按 priority 稳定排序），把「真正会跑的顺序」摊平。
 *
 * 另外附带静态诊断：条件被前序规则包含 ⇒ 该规则不可达（疑似遮蔽）。
 *
 * 代际判定（matchChains / ruleDelta / diffPlans）是浏览器与索引生成的唯一来源：
 * build-manifest.mjs 直接 import 本模块，把相邻代变动摘要写进 manifest.json。
 */

/* ────────────────────────── 词表 ────────────────────────── */

const ELEMENT_CN = {
  cryo: "冰", hydro: "水", pyro: "火", electro: "雷", anemo: "风", geo: "岩", dendro: "草",
  omni: "万能", void: "无色", same: "同色", energy: "充能", physical: "物理", pierce: "穿透",
}

const ACTION_CN = {
  useSkill: "使用技能",
  playCard: "打出卡牌",
  switchActive: "切换出战",
  declareEnd: "宣布结束回合",
  elementalTuning: "元素调和",
}

const SKILL_TYPE_CN = {
  normal_attack: "普通攻击",
  elemental_skill: "元素战技",
  burst: "元素爆发",
  passive: "被动技能",
  technique: "特技",
}

const TAG_CN = {
  food: "料理", weapon: "武器", sword: "单手剑", claymore: "双手剑", pole: "长柄武器",
  catalyst: "法器", bow: "弓", artifact: "圣遗物", talent: "天赋", technique: "特技",
  ally: "伙伴", place: "场地", item: "道具", blessing: "祝福", adventurespot: "冒险家",
  legend: "秘传", resonance: "共鸣", action: "事件", abyss: "深渊", shield: "护盾", barrier: "护盾",
  // 2026-09-19 收尾波 3b 起进入实体 tag 词表的几项（此前落到原始英文）
  eventEffectless: "无效化事件（打出无效果）",
  bondOfLife: "生命之契",
  preparingSkill: "准备技能",
  otherWeapon: "其它武器",
  nightsoulsBlessing: "夜魂加持",
}

/**
 * 反应名 → 中文（`then.prefer_reaction`）。
 * 词表来源 = core `Reaction` 枚举键名 snake_case（validate.ts 的 PREFER_REACTION_NAMES），
 * 数值串形态（`"101"` 一类）由 enumerate 自身产生，落不到这里的兜底分支即原样显示。
 */
const REACTION_CN = {
  melt: "融化", vaporize: "蒸发", overloaded: "超载", superconduct: "超导",
  electro_charged: "感电", frozen: "冻结",
  swirl_cryo: "扩散（冰）", swirl_hydro: "扩散（水）", swirl_pyro: "扩散（火）", swirl_electro: "扩散（雷）",
  crystallize_cryo: "结晶（冰）", crystallize_hydro: "结晶（水）", crystallize_pyro: "结晶（火）", crystallize_electro: "结晶（雷）",
  burning: "燃烧", bloom: "绽放", quicken: "激化",
  lunar_electro_charged: "月感电", lunar_bloom: "月绽放", lunar_crystallize_hydro: "月结晶（水）",
  unspecified: "无",
}

const FALLBACK_CN = {
  baseline: "baseline · 常规策略基线",
  conservative: "conservative · 保守（不冒险空过）",
  declare_end: "declare_end · 直接宣布结束",
}

const OP_CN = { "<=": "≤", ">=": "≥", "==": "=", "!=": "≠", "<": "<", ">": ">" }

/**
 * `sampling.adoptionNote` 的 `:error` 判别位后缀（L1-4，2026-10-10 起）。
 * 词表来源 = `game-plan-v1.ts` 的 `sampling.adoptionNote` 文档：闸**没跑成**的组带该后缀，
 * 与「跑过但零配对读数」机械可分辨。这里只做识别，不做任何判定。
 */
const ADOPTION_NOTE_ERROR_RE = /:error\b/

const CATEGORY_CN = {
  process: "流程",
  self: "我方",
  opponent: "对手",
  dice: "骰子/资源",
  hand: "手牌",
  board: "场面",
  threat: "对手威胁",
  // 序列设施（F1 旗标记忆 / F2 回合内动作史 / F3 实体可观察性）
  flag: "计划旗标",
  history: "本回合史",
  observability: "可观察性",
}

const LAYER_CN = { general: "General（通用层）", single: "Single（对局层）" }

/**
 * 意图 `evidence.source` 闭词表（`PlanIntentV2.evidence`，validate.ts 规则 #12）。
 * v2.0 只产 author / skeleton，后两值是 schema 预留（合法但当前无产出通道）。
 */
const EVIDENCE_SOURCE_CN = {
  author: "作者声明",
  skeleton: "骨架推导",
  self_play_cluster: "自对弈聚类",
  combat_window: "战斗窗口",
}

/** `evidence` 对象 → 人读文本（意图卡与意图网 diff 共用同一口径） */
function evidenceText(ev) {
  if (!ev || typeof ev !== "object") return "—"
  return `${EVIDENCE_SOURCE_CN[ev.source] ?? ev.source}${ev.confidence != null ? ` · 置信 ${ev.confidence}` : ""}`
}

/* ────────────── 锚点断言旁档（AnchorAssertionsV1 / author-anchor-check） ──────────────
   词表唯一来源 = src/runtime/plan-oneshot/cli/author-anchor-check.ts：
   `AnchorAssertionStatus` / `AnchorAssertionLeg` / `AnchorIssueCategory` /
   `AnchorWarningCategory` / `AnchorKillMathBasisVerdict`。未知取值一律原样显示
   （既不吞掉也不猜）——旁档是增量演进的，读侧必须能显示没见过的状态。
   ───────────────────────────────────────────────────────────────────────── */

/** 条目级状态（`AnchorAssertionsV1.killMath[].status` / `comboLines[].status`） */
const ANCHOR_STATUS_CN = { ok: "通过", issue: "问题", unchecked: "未校核" }
/** 三腿状态（`legs.cost` / `legs.damage`）——`absent` = 该腿输入字段没写，不是核对失败 */
const ANCHOR_LEG_CN = { ok: "通过", issue: "问题", unchecked: "未校核", absent: "未给" }
/** prereq 腿：受控 / 自由文本 / 未给 */
const ANCHOR_PREREQ_LEG_CN = { controlled: "受控", "free-text": "自由文本", absent: "未给" }
/** basis.verdict：该条断言走的判定路径（只做诊断，不参与判定） */
const ANCHOR_BASIS_CN = {
  literal: "字面量真值",
  "prereq-bypass": "受控前提旁路",
  dynamic: "动态伤害",
  "no-literal": "无字面量真值",
  "over-allowance": "超余量",
  unresolved: "无法定位变体",
}
/** issue / warning 归类（`AnchorCheckIssue.category`；无 category 的旧旁档走机械归类后的值） */
const ANCHOR_ISSUE_CN = {
  "missing-number": "缺数值",
  "cost-mismatch": "费用不符",
  "cost-mismatch-reducible": "费用不符（有减费来源）",
  "damage-over-allowance": "伤害超余量",
  "not-in-deck": "不在牌表",
  "invalid-number": "非法数值",
  "invalid-type": "类型非法",
  "reaction-unknown": "反应不在词表",
  "reaction-bonus-mismatch": "反应加成不符",
  "reaction-bonus-unverified": "反应加成未核实",
  "skill-def-id-mismatch": "技能 id 不符",
  "kills-hp-unreachable": "killsHp 不可达",
  "coverage-missing": "覆盖度缺失",
  "source-mismatch": "来源名不符",
  "reaction-unreachable": "反应附着不可达",
  other: "其它",
}

/**
 * GamePlanV2 的意图网词表（`game-plan-v2.ts` 的 IntentKindV2，六值封闭）。
 * `kind` 是纯语义标注、不进入执行与打分，所以这里只做人读标签与配色/图标映射，
 * 不参与任何判据。未知 kind 原样显示（既不吞掉也不猜）。
 */
const INTENT_KIND_CN = {
  setup: "铺垫",
  pivot: "转轴",
  convert: "转化",
  burst: "爆发",
  survive: "求生",
  exit: "收尾",
}
const INTENT_KIND_LIST = ["setup", "pivot", "convert", "burst", "survive", "exit"]

/** 意图 kind → 矢量图标（web-ui-core/src/svg 内的文件名） */
const INTENT_KIND_ICON = {
  setup: "TechniqueNormal",
  pivot: "SwitchActiveIcon",
  convert: "TuningIcon",
  burst: "SkillButtonBurstRing",
  survive: "BarrierIcon",
  exit: "Exit",
}

/**
 * 意图网的**三类窗口判定**（`PlanIntentV2` 的 successWhen / failWhen / interruptWhen）。
 * 注意：这里**不含** trace 的 `intent.transition` 取值域（那是 `IntentTransitionReasonV2`
 * 的 entry/edge/success_condition/fail_condition/interrupt_condition/max_actions_reached/plan_end），
 * 也不含 `intentVerdict.verdict` 的 IntentVerdictV2 —— 三者是不同词表，键名巧合而已，别混用。
 */
const WINDOW_CN = {
  success_when: ["达成", "✓"],
  fail_when: ["失效", "✗"],
  interrupt_when: ["中断", "⚡"],
}

/** V4 意图阶段类别（IntentPhaseClassV4：三值封闭） */
const PHASE_CLASS_CN = {
  opening: "开局 opening",
  convert: "转轴 convert",
  close: "收官 close",
}
const PHASE_CLASS_SHORT = {
  opening: "开局",
  convert: "转轴",
  close: "收官",
}

/** V4 handPolicy 组中文名 */
const HAND_POLICY_GROUP_CN = {
  protect: "保护不弃（protect）",
  preferDiscard: "优先调和弃置（preferDiscard）",
  latePlayMaxRound: "最晚出牌回合（latePlayMaxRound）",
}

/** V4 阵亡补位来源词表 */
const DEFEAT_SOURCE_CN = {
  onDefeatChooseActive: "阵亡补位规则（onDefeatChooseActive）",
  legacy_opening: "旧开局出战兜底（legacy_opening）",
  first_candidate: "引擎首候选（first_candidate）",
}

/** V4 LocalSearchV1 词表 */
const LOCAL_SEARCH_TRIGGER_CN = {
  on_action: "每次行动（on_action）",
  on_rule_match: "规则命中后（on_rule_match）",
  on_fallback: "进入兜底前（on_fallback）",
  on_dice_producer: "产骰牌时（on_dice_producer）",
}
const LOCAL_SEARCH_PRUNING_CN = {
  skipWastedDiceProducers: "剪枝空产骰牌",
  pruneUselessTuning: "剪枝无效调和",
  noImmediateSwitchBack: "禁止立即回切",
}
const LOCAL_SEARCH_WEIGHT_CN = {
  hpDiff: "存活 HP 差",
  killDiff: "击杀角色差",
  energyDiff: "充能差",
  shieldDiff: "护盾/出战状态差",
  summonDiff: "召唤物数量差",
  supportDiff: "支援区数量差",
  diceDiff: "剩余可用骰差",
  alignedDiceDiff: "同色/万能骰差",
  handDiff: "手牌数量差",
  oppAuraBonus: "对手附着反应奖励",
  wastedDicePenalty: "无立本余骰惩罚",
  diceGainUtilizationBonus: "产骰后实际消费奖励",
}
const LOCAL_SEARCH_PARAM_CN = {
  enabled: "启用开关",
  triggers: "触发时机",
  when: "激活条件（when）",
  maxDepth: "最大前瞻深度",
  beamWidth: "束宽（beamWidth）",
  maxNodes: "单步最大扩展节点",
  maxSearchesPerGame: "单局最多触发次数",
  fastChainLimit: "快速动作连携上限",
  includeOpponentReply: "含 1 步对手粗略回应",
  overrideMargin: "改写门槛（overrideMargin）",
  candidateKinds: "候选动作类别",
}

/** 元素 → 矢量骰子图标（web-ui-core/src/svg 内的文件名） */
const ELEMENT_DICE_SVG = {
  cryo: "DiceCryo",
  hydro: "DiceHydro",
  pyro: "DicePyro",
  electro: "DiceElectro",
  anemo: "DiceAnemo",
  geo: "DiceGeo",
  dendro: "DiceDendro",
  omni: "DiceOmniS",
  void: "DiceVoid",
  legend: "DiceLegend",
  same: "DiceSame",
  energy: "DiceEnergyNormal",
}

/** 动作种类 → 矢量图标 */
const ACTION_ICON = {
  useSkill: "SkillButtonBurstRing",
  playCard: "ExchangeCard",
  switchActive: "SwitchActiveIcon",
  elementalTuning: "TuningIcon",
  declareEnd: "Exit",
}

/** `when` 字段已知形态 → 人话标签 + 类别 */
const FIELD_RULES = [
  [/^round$/, () => ["回合数", "process"]],
  [/^actionsTakenThisTurn$/, () => ["本回合已行动数", "process"]],
  [/^phase$/, () => ["当前生效阶段 id", "process"]],
  [/^turn$/, () => ["当前行动者下标（决策时无信息）", "process"]],
  [/^(self|opponent)\.active\.defId$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战角色 defId`, m[1] === "self" ? "self" : "opponent"]],
  [/^(self|opponent)\.active\.(hp|energy|maxEnergy|maxHealth)$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战 ${({ hp: "HP", energy: "充能", maxEnergy: "充能上限", maxHealth: "HP 上限" })[m[2]]}`, m[1] === "self" ? "self" : "opponent"]],
  [/^(self|opponent)\.active\.aura$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战附着元素`, "board"]],
  [/^(self|opponent)\.active\.element$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战元素类型`, "board"]],
  [/^(self|opponent)\.active\.alive$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战存活`, "board"]],
  [/^(self|opponent)\.active\.satied$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}出战已饱腹`, "board"]],
  [/^(self|opponent)\.characters\.(\d+)\.(hp|maxHealth|energy|maxEnergy|alive|satied|aura)$/, (m, ctx) => {
    const who = m[1] === "self" ? "我方" : "对手"
    const what = { hp: "HP", maxHealth: "HP 上限", energy: "充能", maxEnergy: "充能上限", alive: "存活", satied: "已饱腹", aura: "附着元素" }[m[3]]
    return [`${who}「${ctx.idName(m[2])}」${what}`, m[1] === "self" ? "self" : "opponent", m[2]]
  }],
  [/^(self|opponent)\.aliveCount$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}存活角色数`, m[1] === "self" ? "self" : "opponent"]],
  [/^dice\.total$/, () => ["剩余骰子总数（仅无色费用可用）", "dice"]],
  [/^dice\.omni$/, () => ["万能骰数量", "dice"]],
  [/^dice\.(\w+)\+omni$/, (m) => [`${ELEMENT_CN[m[1]] ?? m[1]}骰 + 万能骰（元素费用标准写法）`, "dice"]],
  [/^dice\.(\w+)$/, (m) => [`${ELEMENT_CN[m[1]] ?? m[1]}骰数量`, "dice"]],
  [/^hand\.count$/, () => ["手牌数", "hand"]],
  [/^hand\.hasCard\.(\d+)$/, (m, ctx) => [`手牌有「${ctx.idName(m[1])}」`, "hand", m[1]]],
  [/^hand\.countWithTag\.(\w+)$/, (m) => [`手牌中 ${TAG_CN[m[1]] ?? m[1]} 类牌数`, "hand"]],
  [/^opp\.hand\.hasCardP\.(\d+)$/, (m, ctx) => [`对手手牌有「${ctx.idName(m[1])}」的概率`, "threat", m[1]]],
  [/^(self|opponent)\.summons\.count$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}召唤物数`, "board"]],
  [/^(self|opponent)\.supports\.count$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}支援区数`, "board"]],
  [/^opp\.threat\.maxDamage$/, () => ["对手单次动作伤害上界", "threat"]],
  [/^opp\.threat\.lethal$/, () => ["对手可一击斩杀我方出战（上界）", "threat"]],
  [/^opp\.threat\.lethalP$/, () => ["对手一击斩杀概率", "threat"]],
  [/^opp\.threat\.burstReady$/, () => ["对手出战已满充能且付得起爆发", "threat"]],
  [/^opp\.threat\.burstP$/, () => ["对手付得起爆发的概率", "threat"]],
  [/^opp\.threat\.maxDamageAfterSwitch$/, () => ["对手「切换+技能」两动伤害上界", "threat"]],
  // ── L1-8 多步威胁上界与后验融合腿（threat.ts；2026-10-09 实装）──
  // N 域单一来源 = threat.ts 的 MAX_THREAT_ACTIONS（1..3）；N=1 与 maxDamage 同义、
  // N=2 与 maxDamageAfterSwitch 同义，故标签点明「N−1 次换人 + 1 次技能」的构成。
  [/^opp\.threat\.maxDamageWithinActions\.([1-9]\d*)$/, (m) => [`对手 ${m[1]} 个动作内伤害上界（${Number(m[1]) - 1} 次换人 + 1 次技能）`, "threat"]],
  // 后验腿：静态支付概率 ⊕ opp.estimate 手牌后验；快照缺省 ⇒ 逐位回落静态 lethalP / burstP
  [/^opp\.threat\.lethalPPost$/, () => ["对手一击斩杀概率（后验融合 · 缺估计快照时回落静态值）", "threat"]],
  [/^opp\.threat\.burstPPost$/, () => ["对手付得起爆发的概率（后验融合 · 缺估计快照时回落静态值）", "threat"]],
  // ── 对手手牌隐藏信息估计（opp-estimate.ts；未注入快照 ⇒ 恒 undefined）──
  [/^opp\.estimate\.(revealed|unseen)$/, (m) => [m[1] === "revealed" ? "对手已揭示手牌数" : "对手未见证手牌数", "threat"]],
  [/^opp\.estimate\.remaining\.(event|equipment|support|food|resonance)$/, (m) => [`对手未见证池中 ${({ event: "事件", equipment: "装备", support: "支援", food: "料理", resonance: "共鸣" })[m[1]]} 类余量`, "threat"]],
  [/^opp\.estimate\.response\.(heal|diceFix|swap|burst)$/, (m) => [`对手持有「${({ heal: "治疗", diceFix: "骰面修正", swap: "换人", burst: "爆发" })[m[1]]}」回应牌的概率`, "threat"]],
  [/^opp\.estimate\.holdP\.(\d+)$/, (m, ctx) => [`对手持有「${ctx.idName(m[1])}」至少 1 张的概率（揭示跟踪）`, "threat", m[1]]],
  // ── 基础字段里早期遗漏的几项（fields.ts STATIC_FIELDS）──
  [/^opponent\.dice\.total$/, () => ["对手剩余骰子数", "opponent"]],
  [/^opponent\.hand\.count$/, () => ["对手手牌数", "opponent"]],
  [/^(self|opponent)\.declaredEnd$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}已宣布结束回合`, m[1] === "self" ? "self" : "opponent"]],
  // ── B8 座位事实（静态字段，不受 --sequence-fields 影响）──
  [/^self\.side$/, () => ["我方物理座位（0 / 1，整局不变）", "self"]],
  [/^self\.firstMoverThisRound$/, () => ["本回合行动阶段首位行动者是我方（回合开始快照；开局 / 错过回合开始 / 静态回放 ⇒ 不可求值）", "self"]],
  // ── D1 late-play P2：行动窗口下界 ──
  [/^self\.canActAgainThisTurn$/, () => ["本回合我方之后仍有行动窗口（下界：双方未宣布结束且骰池非空）", "self"]],
  // ── 序列设施 F1：计划旗标记忆（未设置 = false）──
  [/^plan\.flag\.([A-Za-z][A-Za-z0-9_]{0,31})$/, (m) => [`本局旗标「${m[1]}」已置位（跨回合持久）`, "flag"]],
  [/^plan\.turnFlag\.([A-Za-z][A-Za-z0-9_]{0,31})$/, (m) => [`本回合旗标「${m[1]}」已置位（回合切换清零）`, "flag"]],
  // ── 序列设施 F2：回合内动作史 ──
  [/^self\.lastActionCase$/, () => ["本回合我方最后选中的动作种类", "history"]],
  [/^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/, (m) => [`本回合已用过${SKILL_TYPE_CN[m[1]] ?? m[1]}`, "history"]],
  [/^self\.cardPlayedThisTurn\.(\d+)$/, (m, ctx) => [`本回合已打出「${ctx.idName(m[1])}」`, "history", m[1]]],
  // ── L1-9：本回合已花骰数（骰池**净支出**；调和记 0）。回合作用域，与 F2 同族 ──
  [/^self\.diceSpentThisTurn$/, () => ["本回合已花骰数（净支出 · 调和记 0）", "dice"]],
  // ── L1-6：调和可达性（fields.ts 的 CAN_AFFORD_FIELD_RE / CAN_REACH_OMNI_FIELD_RE）──
  // K = 允许的调和次数上界；`self.canAfford` 是 boolean（能否**精确支付**该技能），
  // `dice.canReach` 是 number（可达的 <元素>+万能 最大枚数）。
  [/^self\.canAfford\.(\d+)\.withinTunings\.(\d+)$/, (m, ctx) => [`至多 ${m[2]} 次调和内可精确支付「${ctx.idName(m[1])}」`, "dice", m[1]]],
  [/^dice\.canReach\.(\w+?)Omni\.withinTunings\.(\d+)$/, (m) => [`至多 ${m[2]} 次调和内可达的 ${ELEMENT_CN[m[1]] ?? m[1]}骰 + 万能骰`, "dice"]],
  // ── L1-10（F6）：整局计数——与 F2 的动作史同源但**回合切换不清零** ──
  [/^self\.cardPlayedThisGame\.(\d+)$/, (m, ctx) => [`本局已打出「${ctx.idName(m[1])}」的次数`, "history", m[1]]],
  [/^self\.tuningsThisGame$/, () => ["本局已执行调和的次数", "history"]],
  [/^opp\.cardPlayedThisGame\.(\d+)$/, (m, ctx) => [`对手本局已可见打出/弃置「${ctx.idName(m[1])}」的次数`, "opponent", m[1]]],
  // ── 序列设施 F3：实体可观察性 ──
  [/^(self|opponent)\.active\.hasStatus\.(\d+)$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}出战带有状态「${ctx.idName(m[2])}」`, "observability", m[2]]],
  [/^(self|opponent)\.characters\.(\d+)\.hasStatus\.(\d+)$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}「${ctx.idName(m[2])}」带有状态「${ctx.idName(m[3])}」`, "observability", m[2]]],
  [/^(self|opponent)\.(summons|supports)\.has\.(\d+)$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}${m[2] === "summons" ? "召唤物" : "支援"}区有「${ctx.idName(m[3])}」`, "observability", m[3]]],
  [/^(self|opponent)\.(active|characters\.(\d+))\.equipped\.([a-z_]+)$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}${m[3] ? `「${ctx.idName(m[3])}」` : "出战"}装备了 ${TAG_CN[m[4]] ?? m[4]}`, "observability"]],
  [/^(self|opponent)\.(active|characters\.(\d+))\.shield$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}${m[3] ? `「${ctx.idName(m[3])}」` : "出战"}护盾值`, "observability"]],
  // ── 2026-09-19 P0-3 小字段补齐（fields.ts:213-230）──
  // 战斗状态存在性：与 summons/supports.has 同构，读该侧 combatStatuses 区
  [/^(self|opponent)\.combatStatus\.has\.(\d+)$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}出战状态区有「${ctx.idName(m[2])}」`, "observability", m[2]]],
  // 实体变量比较：引擎每实体只暴露一个 visible 变量（定义里最后声明的那个）
  [/^(self|opponent)\.(summons|supports)\.(\d+)\.var\.([A-Za-z_][A-Za-z0-9_]{0,63})$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}${m[2] === "summons" ? "召唤物" : "支援"}「${ctx.idName(m[3])}」的变量 ${m[4]}`, "observability", m[3]]],
  // 夜魂快捷域：不在场 = 0（夜魂加持离场即归零，不是"未知"）
  [/^(self|opponent)\.(active|characters\.(\d+))\.nightsoul$/, (m, ctx) => [`${m[1] === "self" ? "我方" : "对手"}${m[3] ? `「${ctx.idName(m[3])}」` : "出战"}夜魂值`, "observability", m[3]]],
  // 手牌附着：只有己方（对手 handCard 的 attachment 在 exposeState 恒为空）
  [/^hand\.attached\.(\d+)$/, (m, ctx) => [`我方手牌中有已附着「${ctx.idName(m[1])}」的牌`, "hand", m[1]]],
  [/^hand\.(\d+)\.attached\.(\d+)$/, (m, ctx) => [`我方手牌「${ctx.idName(m[1])}」上附着有「${ctx.idName(m[2])}」`, "hand", m[1]]],
  // ── V4 战术谓词（2026-12-09 提案「场上战术谓词补齐」）─────────────────────
  [/^endPhase\.ifBothEndNow\.opponent\.active\.projectedHp$/, () => ["若双方立即结束·对手出战预计 HP", "threat"]],
  [/^endPhase\.ifBothEndNow\.opponent\.active\.projectedHpIsExact$/, () => ["结束阶段预计 HP 为精确引擎值（非静态上界）", "process"]],
  [/^endPhase\.ifBothEndNow\.self\.supports\.(\d+)\.willTrigger$/, (m, ctx) => [`若双方立即结束·我方支援「${ctx.idName(m[1])}」将触发`, "board", m[1]]],
  [/^(self|opponent)\.nextActive\.(defId|hp|aura|alive)$/, (m) => {
    const who = m[1] === "self" ? "我方" : "对手"
    const what = { defId: "defId", hp: "HP", aura: "附着元素", alive: "存活" }[m[2]]
    return [`${who}顺位下一存活角色${what}`, m[1] === "self" ? "self" : "opponent"]
  }],
  [/^(self|opponent)\.(active|characters\.(\d+))\.(frozen|canAct)$/, (m, ctx) => {
    const who = m[1] === "self" ? "我方" : "对手"
    const whoCat = m[1] === "self" ? "self" : "opponent"
    const charLab = m[3] ? `「${ctx.idName(m[3])}」` : "出战"
    return [`${who}${charLab}${m[4] === "frozen" ? "处于冻结状态" : "可行动（未被控制）"}`, whoCat, m[3] ?? undefined]
  }],
  [/^(self|opponent)\.characters\.withAura\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\.count$/, (m) => [`${m[1] === "self" ? "我方" : "对手"}带${ELEMENT_CN[m[2]] ?? m[2]}附着的存活角色数`, "board"]],
  [/^hand\.countAttached\.(\d+)$/, (m, ctx) => [`我方手牌中附着有「${ctx.idName(m[1])}」的牌数`, "hand", m[1]]],
]

/* ────────────────────── 纯函数（可单测） ────────────────────── */

/** 稳定序列化：键排序，保证同一条件集得到同一字符串 */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/**
 * `when` 列表的一项是否为析取组（设施 F4）：`{ anyOf: [原子条件, …] }`。
 * 组内任一为真即整组为真；外层数组仍是合取。组内不允许嵌套 anyOf（schema 限制）。
 */
export function isAnyOfCond(cond) {
  return Boolean(cond) && typeof cond === "object" && Array.isArray(cond.anyOf)
}

/**
 * 条件 → 规范键（顺序无关：when 是合取、anyOf 组内是析取，两者都可交换）。
 * anyOf 组整体作为一个不透明元素：成员递归取键后排序再拼接——
 * 否则 `{anyOf:[…]}` 会因 field/op 缺失而互相碰撞成同一个键。
 */
export function conditionKey(cond) {
  if (isAnyOfCond(cond)) return `anyOf\u0000${cond.anyOf.map(conditionKey).sort().join("\u0001")}`
  return `${cond?.field}\u0000${cond?.op}\u0000${stableStringify(cond?.value)}`
}

/** 取非空字符串数组的排序副本；空则 undefined（不参与身份，旧产物键保持不变） */
export function flagKey(list) {
  const arr = (Array.isArray(list) ? list : []).filter((x) => typeof x === "string" && x)
  return arr.length ? [...arr].sort() : undefined
}

/** 规则身份 = when 多重集 + then + 旗标副作用（理由与 priority 不参与身份） */
export function ruleIdentity(rule) {
  const when = (Array.isArray(rule?.when) ? rule.when : []).map(conditionKey).sort()
  return stableStringify({
    when,
    then: rule?.then ?? null,
    // F1 旗标副作用参与身份：只改了 sets/setsTurn 也是一次行为变更，不能报「未变」
    sets: flagKey(rule?.sets),
    setsTurn: flagKey(rule?.setsTurn),
  })
}

/** 条件集（Map: 规范键 → 条件对象）；when 是合取，换序等价 */
function condMap(rule) {
  const m = new Map()
  for (const c of Array.isArray(rule?.when) ? rule.when : []) m.set(conditionKey(c), c)
  return m
}

/** then 的规范键（动作是否逐字相同） */
export function thenKey(rule) {
  return stableStringify(rule?.then ?? null)
}

/** 两条规则的条件相似度（Jaccard：交集 / 并集）；两侧都无条件时为 1 */
export function conditionSimilarity(a, b) {
  const sa = condMap(a)
  const sb = condMap(b)
  let shared = 0
  for (const k of sa.keys()) if (sb.has(k)) shared++
  const union = sa.size + sb.size - shared
  return union === 0 ? 1 : shared / union
}

/** 「同 action_case 但条件有改动」认定为同一条规则的条件相似度下限 */
export const MODIFY_JACCARD = 0.5

/**
 * 规则链代际匹配（比逐字 diff 更细：把「同一条规则被改写」识别为一条 modified，
 * 而不是「删一条 + 加一条」）。四级判定，逐级降信心：
 *
 *  1. `same` / `reason` / `priority` —— 身份完全相同（when 多重集 + then 逐字相同），
 *     仅理由或 priority 变了；多重集语义：重复规则逐条配对。
 *  2. `modified`（basis=`then`）—— then 逐字相同、条件被改写。最可信的改写。
 *  3. `modified`（basis=`case+similarity`）—— action_case 相同且条件 Jaccard ≥ 阈值。
 *  4. 其余 → `added` / `removed`。
 *
 * 返回 { byIndex: Map<curIndex, {status, baseIndex, basis, similarity}>, added[], removed[] }。
 */
export function matchChains(baseRules, curRules, { jaccard = MODIFY_JACCARD } = {}) {
  const base = baseRules ?? []
  const cur = curRules ?? []
  const usedBase = new Set()
  const byIndex = new Map()

  // ① 身份完全一致（多重集配对）
  const buckets = new Map()
  base.forEach((r, i) => {
    const k = ruleIdentity(r)
    if (!buckets.has(k)) buckets.set(k, [])
    buckets.get(k).push(i)
  })
  cur.forEach((r, j) => {
    const bucket = buckets.get(ruleIdentity(r))
    if (!bucket?.length) return
    const i = bucket.shift()
    usedBase.add(i)
    const br = base[i]
    if ((br?.reason ?? "") !== (r?.reason ?? "")) byIndex.set(j, { status: "reason", baseIndex: i, basis: "identity" })
    else if (br?.priority !== r?.priority) byIndex.set(j, { status: "priority", baseIndex: i, basis: "identity" })
    else byIndex.set(j, { status: "same", baseIndex: i, basis: "identity" })
  })

  // ②③ 改写匹配：候选打分后贪心配对（高分优先），保证 1:1
  const candidates = []
  cur.forEach((r, j) => {
    if (byIndex.has(j)) return
    base.forEach((b, i) => {
      if (usedBase.has(i)) return
      const sameThen = thenKey(b) === thenKey(r)
      const sameCase = b?.then?.action_case != null && b.then.action_case === r?.then?.action_case
      if (!sameThen && !sameCase) return
      const similarity = conditionSimilarity(b, r)
      if (!sameThen && similarity < jaccard) return
      candidates.push({ j, i, sameThen, similarity, score: (sameThen ? 2 : 1) + similarity })
    })
  })
  candidates.sort((a, b) => b.score - a.score || b.similarity - a.similarity || a.j - b.j || a.i - b.i)
  for (const c of candidates) {
    if (byIndex.has(c.j) || usedBase.has(c.i)) continue
    usedBase.add(c.i)
    byIndex.set(c.j, {
      status: "modified",
      baseIndex: c.i,
      basis: c.sameThen ? "then" : "case+similarity",
      similarity: c.similarity,
    })
  }

  const added = []
  cur.forEach((r, j) => {
    if (!byIndex.has(j)) added.push(j)
  })
  const removed = []
  base.forEach((r, i) => {
    if (!usedBase.has(i)) removed.push(i)
  })
  return { byIndex, added, removed }
}

/** 单条规则的改写明细（base → cur）：条件集合差 + then 字段级旧→新 */
export function ruleDelta(baseRule, curRule) {
  const sa = condMap(baseRule)
  const sb = condMap(curRule)
  const condAdded = [...sb].filter(([k]) => !sa.has(k)).map(([, c]) => c)
  const condRemoved = [...sa].filter(([k]) => !sb.has(k)).map(([, c]) => c)

  const a = baseRule?.then ?? {}
  const b = curRule?.then ?? {}
  const thenFields = []
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (stableStringify(a[key]) !== stableStringify(b[key])) thenFields.push({ key, from: a[key], to: b[key] })
  }

  const reasonFrom = baseRule?.reason ?? ""
  const reasonTo = curRule?.reason ?? ""
  // F1 旗标副作用差（set 差集）
  const setsFrom = new Set(baseRule?.sets ?? [])
  const setsTo = new Set(curRule?.sets ?? [])
  const turnFrom = new Set(baseRule?.setsTurn ?? [])
  const turnTo = new Set(curRule?.setsTurn ?? [])
  return {
    condAdded,
    condRemoved,
    thenFields,
    setsAdded: [...setsTo].filter((x) => !setsFrom.has(x)).sort(),
    setsRemoved: [...setsFrom].filter((x) => !setsTo.has(x)).sort(),
    setsTurnAdded: [...turnTo].filter((x) => !turnFrom.has(x)).sort(),
    setsTurnRemoved: [...turnFrom].filter((x) => !turnTo.has(x)).sort(),
    priorityFrom: baseRule?.priority ?? null,
    priorityTo: curRule?.priority ?? null,
    priorityChanged: baseRule?.priority !== curRule?.priority,
    reasonChanged: reasonFrom !== reasonTo,
    reasonFrom,
    reasonTo,
  }
}

/** 变动计数（面板 / 总览 / 侧栏共用同一口径） */
export function summarizeMatch(match, curRuleCount) {
  const c = { added: match.added.length, removed: match.removed.length, modified: 0, priority: 0, reason: 0, same: 0 }
  for (const d of match.byIndex.values()) {
    if (Object.prototype.hasOwnProperty.call(c, d.status)) c[d.status]++
  }
  c.total = curRuleCount ?? 0
  c.changed = c.added + c.removed + c.modified + c.priority + c.reason
  return c
}

/**
 * 计划级代际差异：全局规则链 + 逐阶段（含阶段闸增删与条件变化）+ 开局三段。
 * 规则匹配复用 matchChains；阶段按 phaseId 归组（避免阶段规则与全局规则错配）。
 */
export function diffPlans(basePlan, curPlan) {
  const groups = []

  const rulesGroup = (key, label, baseRules, curRules, extra = {}) => {
    const match = matchChains(baseRules, curRules)
    const counts = summarizeMatch(match, (curRules ?? []).length)
    groups.push({ key, label, baseRules: baseRules ?? [], curRules: curRules ?? [], match, counts, ...extra })
    return counts
  }

  rulesGroup("global", "全局规则链", basePlan?.rules, curPlan?.rules)

  const basePhases = new Map((basePlan?.phases ?? []).map((p) => [p.phaseId, p]))
  const curPhases = new Map((curPlan?.phases ?? []).map((p) => [p.phaseId, p]))
  for (const id of [...new Set([...basePhases.keys(), ...curPhases.keys()])]) {
    const b = basePhases.get(id)
    const c = curPhases.get(id)
    if (b && c) {
      rulesGroup(`phase:${id}`, `阶段 ${id}`, b.rules, c.rules, {
        gateChanged: stableStringify(b.when ?? []) !== stableStringify(c.when ?? []),
        baseWhen: b.when ?? [],
        curWhen: c.when ?? [],
      })
    } else if (c) {
      groups.push({ key: `phase:${id}`, label: `阶段 ${id}`, status: "added", baseRules: [], curRules: c.rules ?? [], counts: { added: (c.rules ?? []).length, removed: 0, modified: 0, priority: 0, reason: 0, same: 0, changed: (c.rules ?? []).length, total: (c.rules ?? []).length } })
    } else {
      groups.push({ key: `phase:${id}`, label: `阶段 ${id}`, status: "removed", baseRules: b.rules ?? [], curRules: [], counts: { added: 0, removed: (b.rules ?? []).length, modified: 0, priority: 0, reason: 0, same: 0, changed: (b.rules ?? []).length, total: 0 } })
    }
  }

  // 开局：出战链 / 换牌 / 重掷，各自按逐字身份做多重集差（条目少，不需要改写匹配）
  const openingDelta = (label, baseList, curList, keyOf) => {
    const baseKeys = (baseList ?? []).map(keyOf)
    const curKeys = (curList ?? []).map(keyOf)
    const used = new Array(baseKeys.length).fill(false)
    const added = []
    let same = 0
    for (let j = 0; j < curKeys.length; j++) {
      const at = baseKeys.findIndex((k, i) => !used[i] && k === curKeys[j])
      if (at >= 0) {
        used[at] = true
        same++
      } else added.push(j)
    }
    const removed = []
    for (let i = 0; i < baseKeys.length; i++) if (!used[i]) removed.push(i)
    return { label, added, removed, same, total: curKeys.length, changed: added.length + removed.length }
  }

  const opening = {
    chooseActive: openingDelta("出战角色", basePlan?.opening?.chooseActive, curPlan?.opening?.chooseActive, (r) => stableStringify({ when: (r.when ?? []).map(conditionKey).sort(), defId: r.characterDefId })),
    // P2-8：`when` 是增量可选闸（省略/[] = 恒真）——**必须进身份**，否则「只加了闸」被报成未变
    mulligan: openingDelta("换牌", basePlan?.opening?.mulligan, curPlan?.opening?.mulligan, (r) => stableStringify({ when: (r.when ?? []).map(conditionKey).sort(), keep: r.keep ?? null, toss: r.toss ?? null })),
    reroll: openingDelta("重掷", basePlan?.opening?.reroll, curPlan?.opening?.reroll, (r) =>
      stableStringify({
        when: (r.when ?? []).map(conditionKey).sort(),
        keep: [...(r.keepElements ?? [])].sort(),
        minKeep: r.minKeep ?? null,
        buckets: r.buckets ?? null,
        keepOmni: r.keepOmni ?? null,
        intentIds: Array.isArray(r.intentIds) ? [...r.intentIds].sort() : null,
      }),
    ),
    // P2-9：selectCard 与 opening 三节同形（数组序求值、无 priority），身份 = when + choose
    selectCard: openingDelta(
      "选牌",
      basePlan?.selectCard,
      curPlan?.selectCard,
      (r) => stableStringify({ when: (r.when ?? []).map(conditionKey).sort(), choose: r.choose ?? null }),
    ),
    // V4：阵亡补位规则（数组序求值，与 opening.chooseActive 彻底分离）
    onDefeatChooseActive: openingDelta(
      "阵亡补位",
      basePlan?.onDefeatChooseActive,
      curPlan?.onDefeatChooseActive,
      (r) => stableStringify({ when: (r.when ?? []).map(conditionKey).sort(), targetDefId: r.targetDefId ?? null }),
    ),
  }
  opening.changed =
    opening.chooseActive.changed +
    opening.mulligan.changed +
    opening.reroll.changed +
    opening.selectCard.changed +
    opening.onDefeatChooseActive.changed

  // 意图网（GamePlanV2）：独立于规则链的一层，差异单独成一组，
  // 但计数并入 totals.changed——否则「全局链一字未动、只改了意图网」会被报成「本代无变动」。
  const mesh = diffMeshes(basePlan, curPlan)
  const meshTotals = { added: 0, removed: 0, changed: 0, edgesAdded: 0, edgesRemoved: 0, edgesChanged: 0 }
  let meshIntroduced = false
  let meshDropped = false
  if (mesh) {
    meshIntroduced = mesh.available === false && mesh.base === null && mesh.cur !== null
    meshDropped = mesh.available === false && mesh.base !== null && mesh.cur === null
    meshTotals.added = mesh.totals.added
    meshTotals.removed = mesh.totals.removed
    meshTotals.changed = mesh.totals.changed
    meshTotals.edgesAdded = mesh.totals.edgesAdded
    meshTotals.edgesRemoved = mesh.totals.edgesRemoved
    meshTotals.edgesChanged = mesh.totals.edgesChanged
    meshTotals.same = mesh.totals.same
    // 意图网整段新增/删除时，added/removed 已经是意图条数，不要再叠加规则差
    meshTotals.changedAll = meshIntroduced || meshDropped ? 0 : mesh.totals.changedAll
  }

  const totals = { added: 0, removed: 0, modified: 0, priority: 0, reason: 0, same: 0, changed: 0, total: 0 }
  for (const g of groups) {
    for (const k of Object.keys(totals)) totals[k] += g.counts[k] ?? 0
  }

  // ── 顶层段：values（声明式价值表 L1-3/5）/ budget（声明式骰配额 L1-9）────────
  // 两段都是**顶层增量可选键**，缺省 ⇒ 执行期行为逐字节不变。但「这一代删了整段预算」
  // 是真实存在的产物事实（round1/round2 的 r1 都删了 budget 段），规则链一字未动时
  // 若不单独成组就会被报成「本代无变动」。故与意图网同纪律：段级差异单独成组、
  // **计数并入 totals.changed**。
  //
  // 配对纪律：values 的槽位 = 键语法本身（`defId:<id>` / `tag:<tag>`），
  // budget.perTurn 的槽位 = 数组下标（**数组序即求值序**、首条 when 全真者生效，
  // 故重排是有语义的改动，不能按内容多重集消解）。同槽不同内容 ⇒ `modified`。
  const sectionDelta = (key, label, baseList, curList, { slotOf, keyOf }) => {
    const baseKeys = baseList.map(keyOf)
    const curKeys = curList.map(keyOf)
    const used = new Array(baseKeys.length).fill(false)
    const added = []
    const modified = []
    let same = 0
    for (let j = 0; j < curKeys.length; j++) {
      let at = baseKeys.findIndex((k, i) => !used[i] && k === curKeys[j])
      if (at >= 0) {
        used[at] = true
        same++
        continue
      }
      at = baseKeys.findIndex((k, i) => !used[i] && slotOf(baseList[i]) === slotOf(curList[j]))
      if (at >= 0) {
        used[at] = true
        modified.push({ baseIndex: at, curIndex: j })
        continue
      }
      added.push(j)
    }
    const removed = []
    for (let i = 0; i < baseKeys.length; i++) if (!used[i]) removed.push(i)
    const counts = { added: added.length, removed: removed.length, modified: modified.length, same, changed: added.length + removed.length + modified.length, total: curKeys.length }
    const status = baseKeys.length === 0 && curKeys.length > 0 ? "added" : curKeys.length === 0 && baseKeys.length > 0 ? "removed" : null
    return { key, label, baseList, curList, added, removed, modified, counts, status }
  }

  const sections = [
    sectionDelta("values", "声明式价值表（values）", Object.entries(basePlan?.values ?? {}).map(([k, v]) => ({ key: k, spec: v })), Object.entries(curPlan?.values ?? {}).map(([k, v]) => ({ key: k, spec: v })), {
      slotOf: (e) => e.key,
      keyOf: (e) => stableStringify({ key: e.key, value: e.spec?.value ?? null, perDie: e.spec?.perDie ?? null }),
    }),
    sectionDelta("budget", "骰预算（budget.perTurn）", (basePlan?.budget?.perTurn ?? []).map((e, i) => ({ key: `#${i}`, spec: e })), (curPlan?.budget?.perTurn ?? []).map((e, i) => ({ key: `#${i}`, spec: e })), {
      slotOf: (e) => e.key,
      keyOf: (e) => stableStringify(e.spec),
    }),
    sectionDelta("handPolicy", "手牌与调和策略（handPolicy）", flattenHandPolicy(basePlan?.handPolicy), flattenHandPolicy(curPlan?.handPolicy), {
      slotOf: (e) => e.key,
      keyOf: (e) => stableStringify({ key: e.key, spec: e.spec }),
    }),
    sectionDelta("localSearch", "声明式局部搜索（localSearch）", flattenLocalSearch(basePlan?.localSearch), flattenLocalSearch(curPlan?.localSearch), {
      slotOf: (e) => e.key,
      keyOf: (e) => stableStringify({ key: e.key, value: e.value }),
    }),
  ]
  for (const s of sections) totals.changed += s.counts.changed

  totals.openingChanged = opening.changed
  totals.phasesChanged = groups.some((g) => g.key !== "global" && (g.counts.changed > 0 || g.gateChanged || g.status))
  totals.changed += opening.changed
  totals.mesh = mesh ? { ...meshTotals, introduced: meshIntroduced, dropped: meshDropped } : null
  totals.changed += (meshTotals.changedAll ?? 0)
  totals.sectionsChanged = sections.reduce((n, s) => n + s.counts.changed, 0)

  return {
    groups,
    sections,
    opening,
    mesh,
    totals,
    changed: totals.changed > 0 || opening.changed > 0 || Boolean(meshIntroduced || meshDropped),
  }
}

/**
 * 取同一个 (模型/单元/层) 下、严格早于 gen 的最近一代（找不到返回 null）。
 * 「从 r1 开始自动标记变动」的取基准规则：r0 无基准，rN 基准 = r(N-1)。
 */
/**
 * F1 计划旗标链：把每条规则的 `sets`/`setsTurn`（写侧）与 when 里的
 * `plan.flag.*` / `plan.turnFlag.*`（读侧）配对，指出三类死链：
 *   - `danglingWrite`：写了没人读（写侧死链尾——seq-fields 实验 H2' 要消的就是它）
 *   - `danglingRead`：本树只读（未写入时该旗标值为 false，`== false` 恒成立；组合计划中也可能由另一层写入）
 *   - `scopeMismatch`：同名却一个写 game 作用域、一个读 turn 作用域
 *
 * 注意与 validate.ts 同一边界：只看本棵树。portfolio 的另一层（Single/General）
 * 可能设置/读取同名旗标，故跨层同名不算死链——UI 上会注明。
 */
export function flagChains(plan) {
  const writes = new Map()
  const reads = new Map()
  const note = (map, name, rec) => {
    if (!map.has(name)) map.set(name, [])
    map.get(name).push(rec)
  }
  const list = (v) => Array.isArray(v) ? v : []
  const read = (conditions, where, priority) => {
    for (const c of list(conditions)) {
      for (const atom of isAnyOfCond(c) ? c.anyOf : [c]) {
        for (const field of [atom?.field, typeof atom?.value === "string" && atom.value.startsWith("$") ? atom.value.slice(1) : null]) {
          const m = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/.exec(field ?? "")
          if (m) note(reads, m[2], { scope: m[1] === "flag" ? "game" : "turn", where, priority })
        }
      }
    }
  }
  const scan = (rules, where) => {
    for (const r of list(rules)) {
      read(r?.when, where, r?.priority)
      for (const [i, option] of [r, ...list(r?.thenFallbacks)].entries()) {
        const site = { where: i ? `${where} 备选${i}` : where, priority: r?.priority, then: option?.then }
        for (const n of list(option?.sets)) note(writes, n, { scope: "game", ...site })
        for (const n of list(option?.setsTurn)) note(writes, n, { scope: "turn", ...site })
      }
    }
  }
  const scanHandPolicy = (hp, where) => {
    if (!hp || typeof hp !== "object") return
    for (const group of ["protect", "preferDiscard", "latePlayMaxRound"]) {
      for (const [i, entry] of list(hp[group]).entries()) read(entry?.when, `${where} ${group} 第${i + 1}条`)
    }
  }
  const scanChance = (node, where, depth = 0) => {
    if (depth > 64 || !node || typeof node !== "object") return
    if (node.kind === "chance") {
      read(node.when, where)
      for (const [i, br] of list(node.branches).entries()) {
        read(br?.when, `${where} 分支${i + 1}`)
        scanChance(br?.continuation, `${where} 分支${i + 1}`, depth + 1)
      }
    } else if (node.kind === "decision") {
      for (const [i, cand] of list(node.candidates).entries()) {
        scanChance(cand?.continuation, `${where} 候选${i + 1}`, depth + 1)
      }
    }
  }
  scan(plan?.rules, "全局链")
  scan(plan?.reflexRules, "反射层")
  for (const [key, rows] of Object.entries(plan?.opening ?? {})) {
    for (const [i, row] of list(rows).entries()) read(row?.when, `开局 ${key} 第${i + 1}条`)
  }
  for (const ph of list(plan?.phases)) {
    read(ph?.when, `阶段 ${ph?.phaseId} 入口`)
    scan(ph?.rules, `阶段 ${ph?.phaseId}`)
  }
  for (const it of list(plan?.intents)) {
    const where = `意图 ${it?.id}`
    scan(it?.rules, where)
    for (const [key, label] of Object.entries({ entry_when: "入口", success_when: "成功", fail_when: "失败", interrupt_when: "中断" })) read(it?.[key], `${where} ${label}`)
    for (const edge of list(it?.next)) read(edge?.condition, `${where} → ${edge?.to}`)
    for (const [i, step] of list(it?.script?.steps).entries()) read(step?.checkpoint, `${where} 脚本第${i + 1}步`)
    scanHandPolicy(it?.handPolicy, `${where} handPolicy`)
  }
  for (const [i, row] of list(plan?.selectCard).entries()) read(row?.when, `选牌 第${i + 1}条`)
  for (const [i, row] of list(plan?.onDefeatChooseActive).entries()) read(row?.when, `阵亡补位 第${i + 1}条`)
  for (const [i, entry] of list(plan?.budget?.perTurn).entries()) read(entry?.when, `骰预算 第${i + 1}条`)
  scanHandPolicy(plan?.handPolicy, "handPolicy")
  read(plan?.localSearch?.when, "localSearch")
  scanChance(plan?.chance, "chance")
  for (const [i, trg] of list(plan?.roles?.switchTriggers).entries()) read(trg?.when, `roles.switchTriggers 第${i + 1}条`)
  const names = [...new Set([...writes.keys(), ...reads.keys()])].sort()
  return names.map((name) => {
    const w = writes.get(name) ?? []
    const rd = reads.get(name) ?? []
    return {
      name,
      writes: w,
      reads: rd,
      danglingWrite: w.length > 0 && rd.length === 0,
      danglingRead: rd.length > 0 && w.length === 0,
      scopeMismatch: w.length > 0 && rd.length > 0 && !w.some((x) => rd.some((y) => x.scope === y.scope)),
    }
  })
}

/* ─────────────────── GamePlanV2 意图网（intent mesh）───────────────────
   V2 = V1 + `intents[]`。形态与 V1 的「阶段闸 + 全局链」有本质差别，读法也不同：

     - **顺序无语义**：谁能激活由 `entry_priority`（大者先）决定，`intents[]` 的
       数组顺序不得当成优先级；边同理，由 `IntentEdgeV2.priority` 定序。
     - **意图 = 一个有进有出、带局部规则链的状态**：进（entry_when / 上游边）、
       在（rules）、出（success/fail/interrupt_when + next 边 + horizon 动作数闸）。
     - 意图网与全局链**共同**构成决策面（设计 D-6）：V1 是它的退化情形
       （无 intents ⇒ 全部决策落到全局链）。

   于是本文件的渲染也相应变形：不画「阶段脊柱」，改画**入口仲裁带 + 意图图 +
   逐意图卡片**。所有判据都是语法层面的（条件蕴含不判定），与 mesh-stats 的
   `unknown` 桶同一纪律：**不可达**与**判定不了**必须分开说。
   ───────────────────────────────────────────────────────────────────────── */

/** 归一化 V4 HandPolicyV1（三组全空或缺失 ⇒ null） */
function normalizeHandPolicy(hp) {
  if (!hp || typeof hp !== "object") return null
  const protect = Array.isArray(hp.protect) ? hp.protect : []
  const preferDiscard = Array.isArray(hp.preferDiscard) ? hp.preferDiscard : []
  const latePlayMaxRound = Array.isArray(hp.latePlayMaxRound) ? hp.latePlayMaxRound : []
  if (!protect.length && !preferDiscard.length && !latePlayMaxRound.length) return null
  return { protect, preferDiscard, latePlayMaxRound }
}

function flattenHandPolicy(hp) {
  const n = normalizeHandPolicy(hp)
  if (!n) return []
  const out = []
  const seen = new Map()
  for (const group of ["protect", "preferDiscard", "latePlayMaxRound"]) {
    for (const entry of n[group]) {
      const baseKey = `${group}:${entry?.cardDefId ?? "?"}`
      const idx = seen.get(baseKey) ?? 0
      seen.set(baseKey, idx + 1)
      out.push({ key: `${baseKey}#${idx}`, group, spec: entry })
    }
  }
  return out
}

function flattenLocalSearch(ls) {
  if (!ls || typeof ls !== "object") return []
  const out = []
  for (const k of [
    "enabled",
    "triggers",
    "when",
    "maxDepth",
    "beamWidth",
    "maxNodes",
    "maxSearchesPerGame",
    "fastChainLimit",
    "includeOpponentReply",
    "overrideMargin",
    "candidateKinds",
  ]) {
    if (ls[k] !== undefined) out.push({ key: k, value: ls[k] })
  }
  if (ls.pruning && typeof ls.pruning === "object") {
    for (const k of Object.keys(ls.pruning).sort()) {
      if (ls.pruning[k] !== undefined) out.push({ key: `pruning.${k}`, value: ls.pruning[k] })
    }
  }
  if (ls.leafWeights && typeof ls.leafWeights === "object") {
    for (const k of Object.keys(ls.leafWeights).sort()) {
      if (ls.leafWeights[k] !== undefined) out.push({ key: `leafWeights.${k}`, value: ls.leafWeights[k] })
    }
  }
  return out
}

/** 对重掷分桶按执行口径排序：element 桶恒先于 anySame，同类按 priority 升序 */
function sortedRerollBuckets(buckets) {
  if (!Array.isArray(buckets) || !buckets.length) return []
  return buckets
    .map((b, idx) => ({ b, idx }))
    .sort((a, b) => {
      const ak = a.b?.kind === "element" ? 0 : 1
      const bk = b.b?.kind === "element" ? 0 : 1
      if (ak !== bk) return ak - bk
      return (a.b?.priority ?? 0) - (b.b?.priority ?? 0) || a.idx - b.idx
    })
    .map((x) => x.b)
}

/** 边的稳定键（同一源意图内 priority 不唯一，故必须带声明序） */
export function edgeKey(edge) {
  return `${edge?.from}\u0000${edge?.to}\u0000${edge?.idx}`
}

/**
 * 恒真边遮蔽：`∃ e' ∈ next(e.from): condition(e') == [] ∧ priority(e') > priority(e)`
 * —— 与 `mesh-stats.ts` 的 `shadowedEdges` **逐字同一条规则**（唯一判据来源在那边，
 * 这里只复刻以便在浏览器里标注；改判据必须两边一起改）。
 *
 * 注意这里**不做条件蕴含判定**：`[round>=5]` 不会被 `[round>=3]` 判成被遮蔽
 * （那需要求解蕴含关系，超出静态判据的授权范围）。返回 Map<edgeKey, 遮蔽边>。
 */
export function shadowedEdgesOf(edges) {
  const byFrom = new Map()
  for (const e of edges ?? []) {
    if (!byFrom.has(e.from)) byFrom.set(e.from, [])
    byFrom.get(e.from).push(e)
  }
  const out = new Map()
  for (const list of byFrom.values()) {
    const taut = list.filter((e) => e.condition.length === 0)
    if (!taut.length) continue
    for (const e of list) {
      const shadower = taut.find((t) => t !== e && (t.priority ?? -Infinity) > (e.priority ?? -Infinity))
      if (shadower) out.set(edgeKey(e), shadower)
    }
  }
  return out
}

/**
 * 计划 → 归一化意图网。无 `intents` 或为空（V1 退化情形）返回 null。
 *
 * 诊断项全部是**语法**判据，且刻意区分三种「没被激活」：
 *   - `danglingEdges`：边的 `to` 不在本计划的意图里（schema 违规，规则 #2）——真错
 *   - `shadowedEntries`：被更高优先级的**恒真入口**挡住的意图——静态必不可能由入口进
 *   - `notEnterable`：既不是有效入口、也没有任何入边——静态不可达
 * 判定不了的一律不报（条件蕴含不做检查，对齐 mesh-stats 的 unknown 桶）。
 */
export function meshOf(plan) {
  const raw = Array.isArray(plan?.intents) ? plan.intents : []
  if (raw.length === 0) return null

  const nodes = raw.map((it, idx) => {
    const id = String(it?.id ?? `#${idx}`)
    const edges = (Array.isArray(it?.next) ? it.next : []).map((e, k) => ({
      from: id,
      to: String(e?.to ?? ""),
      priority: typeof e?.priority === "number" ? e.priority : null,
      condition: Array.isArray(e?.condition) ? e.condition : [],
      idx: k,
    }))
    const hz = it?.horizon
    return {
      idx,
      id,
      kind: typeof it?.kind === "string" && it.kind ? it.kind : null,
      phaseClass: it?.phaseClass === "opening" || it?.phaseClass === "convert" || it?.phaseClass === "close" ? it.phaseClass : null,
      allowEarlyEndForInitiative: it?.allowEarlyEndForInitiative === true,
      handPolicy: normalizeHandPolicy(it?.handPolicy),
      label: typeof it?.label === "string" && it.label ? it.label : null,
      entryPriority: typeof it?.entry_priority === "number" ? it.entry_priority : null,
      entryWhen: Array.isArray(it?.entry_when) ? it.entry_when : [],
      rules: Array.isArray(it?.rules) ? it.rules : [],
      edges,
      successWhen: Array.isArray(it?.success_when) ? it.success_when : [],
      failWhen: Array.isArray(it?.fail_when) ? it.fail_when : [],
      interruptWhen: Array.isArray(it?.interrupt_when) ? it.interrupt_when : [],
      horizon: hz && typeof hz === "object" ? { min: hz.min ?? null, max: hz.max ?? null } : null,
      evidence: it?.evidence && typeof it.evidence === "object" ? it.evidence : null,
      // 宏动作序列（option sequences P1/P2）：静态面，纹理与判据无关（纯展示）。
      // **不进 diffMeshes**：代际变动面板沿用原有字段集，避免改变 build 期写入
      // manifest 的 changeSummary（viewer.js 的 diffPlans 被 build-manifest 直接 import）。
      script: scriptOf(it),
    }
  })

  const byId = new Map(nodes.map((n) => [n.id, n]))
  const edges = nodes.flatMap((n) => n.edges)
  const incoming = new Map(nodes.map((n) => [n.id, []]))
  for (const e of edges) if (incoming.has(e.to)) incoming.get(e.to).push(e)

  // 入口仲裁：entry_priority 降序（大者先求值），同值保持声明序——**纯展示序**
  const entryOrder = [...nodes].sort(
    (a, b) => (b.entryPriority ?? -Infinity) - (a.entryPriority ?? -Infinity) || a.idx - b.idx,
  )

  // ── §6.2 机械可达性：与 mesh-stats.ts 的 collectMeshStatics 逐字同规则 ──
  // E_eff := { 非恒真入口 } ∪ { 恒真族里 entry_priority 最高者 i* }
  // R     := 从 E_eff 出发沿**全部**声明边的可达闭包（过近似，保证零假阳性）
  // 恒真族里除 i* 之外的入口被遮蔽（校验 #4 应已拦下；此处只诊断）
  const tautological = nodes.filter((n) => n.entryWhen.length === 0)
  let winner = null
  for (const n of tautological) if (winner === null || (n.entryPriority ?? -Infinity) > (winner.entryPriority ?? -Infinity)) winner = n
  const entryShadowedIds = new Set(tautological.filter((n) => n !== winner).map((n) => n.id))
  const effectiveEntries = [...nodes.filter((n) => n.entryWhen.length > 0), ...(winner ? [winner] : [])]

  const reachable = new Set()
  const queue = effectiveEntries.map((n) => n.id)
  let guard = 0
  while (queue.length && guard++ < 100000) {
    const id = queue.shift()
    if (reachable.has(id)) continue
    reachable.add(id)
    for (const e of byId.get(id)?.edges ?? []) if (byId.has(e.to) && !reachable.has(e.to)) queue.push(e.to)
  }
  const unreachableIntents = nodes.filter((n) => !reachable.has(n.id))
  const unreachableIds = new Set(unreachableIntents.map((n) => n.id))

  const danglingEdges = edges.filter((e) => !byId.has(e.to))
  const shadowedEdges = shadowedEdgesOf(edges)
  const noIn = new Set(nodes.filter((n) => (incoming.get(n.id) ?? []).length === 0).map((n) => n.id))
  const orphanIntents = nodes.length > 1 ? nodes.filter((n) => noIn.has(n.id) && n.edges.length === 0) : []
  const duplicateEntryPriority = []
  {
    const seen = new Map()
    for (const n of nodes) {
      if (n.entryPriority == null) continue
      if (seen.has(n.entryPriority)) duplicateEntryPriority.push(n.entryPriority)
      else seen.set(n.entryPriority, n.id)
    }
  }
  const deadEnds = nodes.filter(
    (n) => n.edges.length === 0 && !n.successWhen.length && !n.failWhen.length && !n.interruptWhen.length,
  )
  const selfLoops = edges.filter((e) => e.from === e.to)
  const shadowedEntries = entryOrder.filter((n) => entryShadowedIds.has(n.id))
  const stageCounts = { opening: 0, convert: 0, close: 0, unlabeled: 0 }
  for (const n of nodes) {
    if (n.phaseClass) stageCounts[n.phaseClass]++
    else stageCounts.unlabeled++
  }
  const crossClassEdges = edges.filter((e) => {
    const fc = byId.get(e.from)?.phaseClass
    const tc = byId.get(e.to)?.phaseClass
    return Boolean(fc && tc && fc !== tc)
  }).length
  const v4Stage = {
    hasAny: stageCounts.opening + stageCounts.convert + stageCounts.close > 0,
    counts: stageCounts,
    crossClassEdges,
    missingClasses: ["opening", "convert", "close"].filter((c) => stageCounts[c] === 0),
  }

  return {
    nodes,
    byId,
    edges,
    incoming,
    entryOrder,
    effectiveEntries,
    shadowedEntries,
    shadowedIds: entryShadowedIds,
    tautologicalEntry: winner,
    unreachableIntents,
    unreachableIds,
    danglingEdges,
    shadowedEdges,
    orphanIntents,
    duplicateEntryPriority: [...new Set(duplicateEntryPriority)].sort((a, b) => a - b),
    deadEnds,
    selfLoops,
    v4Stage,
    ruleCount: nodes.reduce((n, x) => n + x.rules.length, 0),
    hasIssue: danglingEdges.length > 0 || unreachableIntents.length > 0 || duplicateEntryPriority.length > 0,
  }
}

/** 入口条件集合的规范键（顺序无关，anyOf 组整体作一项） */
function whenKey(when) {
  return (Array.isArray(when) ? when : []).map(conditionKey).sort().join("\u0001")
}

/**
 * 意图网的代际差异（V1→V2 与 rN←r(N-1) 共用同一条路径）。
 *
 * 意图按 `id` 配对（id 是声明里的稳定锚点，不是位置）；配对上的再看：
 * 入口优先级 / 入口条件 / 窗口条件 / 动作数闸 / 边集合 / 局部规则链 / 元数据。
 * 边按 `to` 配对（同一源意图内 `to` 唯一是常规写法；重复 `to` 退化为多重集差）。
 */
export function diffMeshes(basePlan, curPlan) {
  const b = meshOf(basePlan)
  const c = meshOf(curPlan)
  if (!b && !c) return null

  const baseById = b?.byId ?? new Map()
  const curById = c?.byId ?? new Map()
  const added = []
  const removed = []
  const changed = []
  const same = []

  for (const n of c?.nodes ?? []) if (!baseById.has(n.id)) added.push(n)
  for (const n of b?.nodes ?? []) if (!curById.has(n.id)) removed.push(n)

  for (const cur of c?.nodes ?? []) {
    const base = baseById.get(cur.id)
    if (!base) continue
    const fields = []
    if (base.entryPriority !== cur.entryPriority) fields.push({ key: "entry_priority", from: base.entryPriority, to: cur.entryPriority })
    if (base.kind !== cur.kind) fields.push({ key: "kind", from: base.kind, to: cur.kind })
    if (base.phaseClass !== cur.phaseClass) fields.push({ key: "phaseClass", from: base.phaseClass, to: cur.phaseClass })
    if (base.allowEarlyEndForInitiative !== cur.allowEarlyEndForInitiative) fields.push({ key: "allowEarlyEndForInitiative", from: base.allowEarlyEndForInitiative, to: cur.allowEarlyEndForInitiative })
    if ((base.label ?? null) !== (cur.label ?? null)) fields.push({ key: "label", from: base.label, to: cur.label })
    if (whenKey(base.entryWhen) !== whenKey(cur.entryWhen)) fields.push({ key: "entry_when", conds: true })
    for (const k of ["successWhen", "failWhen", "interruptWhen"]) {
      if (whenKey(base[k]) !== whenKey(cur[k])) fields.push({ key: k.replace(/When$/, "_when"), conds: true })
    }
    if (stableStringify(base.horizon) !== stableStringify(cur.horizon)) fields.push({ key: "horizon", from: base.horizon, to: cur.horizon })
    if (stableStringify(base.handPolicy) !== stableStringify(cur.handPolicy)) fields.push({ key: "handPolicy", from: base.handPolicy, to: cur.handPolicy })
    // evidence 是纯元数据（不进执行/打分），但它是**溯源信息**——改了来源/置信度
    // 也必须显示出来，否则「只改了 evidence」会被报成该意图未变（旧实现整键漏比）。
    if (stableStringify(base.evidence) !== stableStringify(cur.evidence)) {
      fields.push({ key: "evidence", from: base.evidence, to: cur.evidence })
    }

    // 边：按 to 配对（同 to 多条时退化为「有多少条」的多重集差）
    const baseByTo = new Map()
    for (const e of base.edges) {
      if (!baseByTo.has(e.to)) baseByTo.set(e.to, [])
      baseByTo.get(e.to).push(e)
    }
    const edgesAdded = []
    const edgesRemoved = []
    const edgesChanged = []
    const usedTo = new Set()
    for (const e of cur.edges) {
      const list = baseByTo.get(e.to)
      const at = list?.findIndex((x, i) => !usedTo.has(`${e.to}#${i}`))
      if (!list || at == null || at < 0) {
        edgesAdded.push(e)
        continue
      }
      const k = `${e.to}#${at}`
      usedTo.add(k)
      const be = list[at]
      if (be.priority !== e.priority || whenKey(be.condition) !== whenKey(e.condition)) {
        edgesChanged.push({ from: e.from, to: e.to, priorityFrom: be.priority, priorityTo: e.priority, conditionChanged: whenKey(be.condition) !== whenKey(e.condition), base: be, cur: e })
      }
    }
    // 未配对的基准边 = 被删除的边。序号必须与配对循环**同一个口径**
    // （每个 `to` 各自的第几条），不能用整条边数组的下标——否则同一 to 的多条边会互相错位
    const biByTo = new Map()
    for (const e of base.edges) {
      const idx = (biByTo.get(e.to) ?? -1) + 1
      biByTo.set(e.to, idx)
      if (!usedTo.has(`${e.to}#${idx}`)) edgesRemoved.push(e)
    }

    const match = matchChains(base.rules, cur.rules)
    const counts = summarizeMatch(match, cur.rules.length)

    const touched = fields.length || edgesAdded.length || edgesRemoved.length || edgesChanged.length || counts.changed
    if (touched) changed.push({ base, cur, fields, edgesAdded, edgesRemoved, edgesChanged, match, counts, baseRules: base.rules, curRules: cur.rules })
    else same.push(cur)
  }

  const totals = {
    added: added.length,
    removed: removed.length,
    changed: changed.length,
    same: same.length,
    edgesAdded: changed.reduce((n, x) => n + x.edgesAdded.length, 0) + added.reduce((n, x) => n + x.edges.length, 0),
    edgesRemoved: changed.reduce((n, x) => n + x.edgesRemoved.length, 0) + removed.reduce((n, x) => n + x.edges.length, 0),
    edgesChanged: changed.reduce((n, x) => n + x.edgesChanged.length, 0),
    rulesAdded: changed.reduce((n, x) => n + x.counts.added, 0),
    rulesRemoved: changed.reduce((n, x) => n + x.counts.removed, 0),
    rulesModified: changed.reduce((n, x) => n + x.counts.modified, 0),
  }
  totals.changedAll = totals.added + totals.removed + totals.changed
  return { available: Boolean(b && c), added, removed, changed, same, totals, base: b, cur: c }
}

/**
 * 取有序代际列表中 gen 的前一个（「从 r1 起自动对比上一代」的取基准规则）。
 *
 * **不做排序**：顺序由调用方给定——锦标赛是 r0→r1→…（按 genOrder），
 * 实验 run 目录是手臂序（off→on→oncons，见 build-manifest 的 ARM_ORDER）。
 * 传进来的 gens 必须是已排序的（gensOfContext 保证）。
 */
export function prevGenOf(gens, gen) {
  const at = (gens ?? []).indexOf(gen)
  return at > 0 ? gens[at - 1] : null
}

/**
 * 静态遮蔽检测（在**给定的求值顺序**上判定，不重排）。
 *
 * i 在 j 之前求值，且「凡 j 命中者 i 必命中」⇔ conditions(i) ⊆ conditions(j)。
 * 此时 j 永远轮不到，判为遮蔽。conditions 为空 = 恒真 ⇒ 遮蔽其后全部规则。
 * 返回 Map<数组下标, 遮蔽者下标>。
 */
export function findShadowedInOrder(rules) {
  const sets = (rules ?? []).map((r) => new Set((Array.isArray(r?.when) ? r.when : []).map(conditionKey)))
  const out = new Map()
  for (let j = 0; j < sets.length; j++) {
    for (let i = 0; i < j; i++) {
      if (sets[i].size > sets[j].size) continue
      let subset = true
      for (const k of sets[i]) {
        if (!sets[j].has(k)) { subset = false; break }
      }
      if (subset) { out.set(j, i); break }
    }
  }
  return out
}

/**
 * 层内遮蔽检测：先按引擎真实的求值顺序（priority 升序、同 priority 保原顺序）
 * 稳定排序再判定，返回的 Map 仍以**原始下标**为键。
 *
 * 不能直接按数组顺序判定：产物里 priority 与数组顺序并不一致（实测有棵树的
 * priority 88 规则排在 priority 65.5 之前），按数组序会给出方向相反的假阳性。
 */
export function findShadowed(rules) {
  const order = (rules ?? [])
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r?.priority ?? 0) - (b.r?.priority ?? 0) || a.i - b.i)
  const out = new Map()
  for (const [j, i] of findShadowedInOrder(order.map((o) => o.r))) out.set(order[j].i, order[i].i)
  return out
}

/** rule-chain.ts combinedChain 的层内排序：phase 规则前置 + global，按 (priority, 原序) 稳定排序 */
export function sortLayerChain(plan) {
  const phaseRules = (plan?.phases ?? []).flatMap((p) =>
    (p?.rules ?? []).map((r) => ({ rule: r, scope: "phase", phaseId: p.phaseId })),
  )
  const globalRules = (plan?.rules ?? []).map((r) => ({ rule: r, scope: "global", phaseId: null }))
  return [...phaseRules, ...globalRules]
    .map((x, order) => ({ ...x, order }))
    .sort((a, b) => (a.rule?.priority ?? 0) - (b.rule?.priority ?? 0) || a.order - b.order)
}

/** 分享码 → 牌组（与 @gi-tcg/assets-manager sharing.ts 同构） */
export function decodeDeck(code, shareIdMap) {
  try {
    const bin = atob(code)
    const arr = Array.from(bin, (c) => c.codePointAt(0))
    if (arr.length !== 51) throw new Error("bad length")
    const last = arr.pop()
    const reordered = [
      ...Array.from({ length: 25 }, (_, i) => (arr[2 * i] - last) & 0xff),
      ...Array.from({ length: 25 }, (_, i) => (arr[2 * i + 1] - last) & 0xff),
      0,
    ]
    const flat = Array.from({ length: 17 }).flatMap((_, i) => [
      (reordered[i * 3] << 4) + (reordered[i * 3 + 1] >> 4),
      ((reordered[i * 3 + 1] & 0xf) << 8) + reordered[i * 3 + 2],
    ])
    flat.pop()
    const ids = flat.map((shareId) => {
      const id = shareIdMap[String(shareId)]
      if (!id) throw new Error("unknown share id")
      return Number(id)
    })
    return { characters: ids.slice(0, 3), cards: ids.slice(3) }
  } catch {
    return null
  }
}

/** 计数聚合：defId 数组 → [[defId, 张数], …]（按张数降序，同数按 id 升序） */
export function countBy(array) {
  const m = new Map()
  for (const id of array ?? []) m.set(id, (m.get(id) ?? 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])
}

/* ─────────────── 冗余模式统计（判据唯一来源 = src/runtime/plan-oneshot/pattern-stats.ts） ───────────────
   浏览器只消费 manifest 里每棵树的 `tree.stats`（build-manifest 从
   pattern-stats-export.ts 的 compact 视图合并而来），本文件**不重写任何判据**，
   只做「取值 → 人话 / 阈值 / 代际 delta / 聚合」。stats 缺失（旧索引、桥接失败、
   单棵树解析失败）时全部函数返回空值，UI 走「统计不可用」分支。
   ───────────────────────────────────────────────────────────────────────── */

/** 克隆家族覆盖率徽章阈值（黄 / 红）；改这两个常量即改侧栏与总览的标色口径 */
export const CLONE_COVERAGE_WARN = 0.4
export const CLONE_COVERAGE_BAD = 0.55

/** 克隆家族覆盖率 = 家族成员数 / 规则总数（stats 缺失或规则数为 0 → null） */
export function cloneCoverageRate(stats) {
  if (!stats || !(stats.rules > 0)) return null
  return stats.cloneCoveredRules / stats.rules
}

/** 侧栏/列表徽章：≥BAD 红、≥WARN 黄、其余灰；无统计返回 null */
export function cloneBadge(stats) {
  const rate = cloneCoverageRate(stats)
  if (rate === null) return null
  const level = rate >= CLONE_COVERAGE_BAD ? "bad" : rate >= CLONE_COVERAGE_WARN ? "warn" : "ok"
  return { level, rate, text: `克隆 ${(rate * 100).toFixed(0)}%` }
}

/**
 * 六个单树指标的取值器（摘要 / 代际 delta / 数据集聚合共用同一口径）。
 * 一律 lowerIsBetter：这些都是「写了但不产生信息的冗余」，下降 = 压缩生效。
 * 数值格式化只做展示，不改判据。
 */
export const STATS_METRIC_DEFS = [
  {
    id: "crossScope",
    label: "跨 scope 复制",
    pick: (s) => s.crossScopeExtra,
    format: (v, s) => `${v} 副本 / ${s.crossScopeGroups} 组${s.subsetPairs ? ` · 子集对 ${s.subsetPairs}` : ""}`,
    lowerIsBetter: true,
  },
  {
    id: "clone",
    label: "克隆家族",
    pick: (s) => (s.rules > 0 ? s.cloneCoveredRules / s.rules : 0),
    format: (v, s) => `${(v * 100).toFixed(1)}% · ${s.cloneCoveredRules}/${s.rules} 条 / ${s.cloneFamilies} 家族（最大 ${s.cloneMaxSize}）`,
    lowerIsBetter: true,
  },
  {
    id: "idRedundancy",
    label: "id 冗余",
    pick: (s) => s.idSkillDefId + s.idHasCard,
    format: (v, s) => `${v} 条（技能 ${s.idSkillDefId} / 卡 ${s.idHasCard}）`,
    lowerIsBetter: true,
  },
  {
    id: "diceGate",
    label: "零信息骰子闸",
    pick: (s) => s.soleTotalGE1 + s.doubleDice,
    format: (v, s) => `${v} 条（total≥1 ${s.soleTotalGE1} / 多闸 ${s.doubleDice}）`,
    lowerIsBetter: true,
  },
  {
    id: "mulligan",
    label: "mulligan 空键",
    pick: (s) => s.mulliganBoilerplate,
    format: (v) => `${v} 条`,
    lowerIsBetter: true,
  },
  {
    id: "reason",
    label: "reason 体量",
    pick: (s) => s.reasonChars,
    format: (v, s) => `${v} 字符（${s.charsPerRule}/规则 · ${((s.reasonShareOfBytes ?? 0) * 100).toFixed(1)}% 树体积）`,
    lowerIsBetter: true,
  },
]

/** 六指标摘要（面板一行式；value 为 0 时 zero=true 供灰显） */
export function statsMetrics(stats) {
  if (!stats) return []
  return STATS_METRIC_DEFS.map((d) => {
    const value = d.pick(stats)
    return { id: d.id, label: d.label, value, text: d.format(value, stats), zero: value === 0 }
  })
}

/**
 * 六指标代际 delta（本工具的核心受众场景：验证压缩提示词是否生效）。
 * direction：better（下降 = 冗余变少）/ worse（上升 = 恶化）/ flat（不变）。
 */
export function statsDelta(baseStats, curStats) {
  if (!baseStats || !curStats) return []
  return STATS_METRIC_DEFS.map((d) => {
    const from = d.pick(baseStats)
    const to = d.pick(curStats)
    const delta = to - from
    const direction = Math.abs(delta) < 1e-9 ? "flat" : (delta < 0) === d.lowerIsBetter ? "better" : "worse"
    const isRate = d.id === "clone"
    const sign = delta >= 0 ? "+" : ""
    const text = isRate
      ? `${(from * 100).toFixed(1)}% → ${(to * 100).toFixed(1)}%（${sign}${(delta * 100).toFixed(1)}pt）`
      : `${from} → ${to}（${sign}${delta}）`
    return { id: d.id, label: d.label, from, to, delta, direction, text }
  })
}

/**
 * 数据集级聚合：按 (模型, 卡组单元, 层) 分组，出「每桶一行」的主要指标均值/合计。
 * 只聚合有 stats 的树；返回行带 trees / rules 便于判断样本量。
 */
export function aggregateStats(trees) {
  const groups = new Map()
  for (const t of trees ?? []) {
    const s = t?.stats
    if (!s) continue
    const key = `${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`
    let g = groups.get(key)
    if (!g) {
      g = {
        key, model: t.model, unit: t.unit, layer: t.layer, label: t.label ?? null,
        trees: 0, rules: 0, crossScopeGroups: 0, crossScopeExtra: 0, subsetPairs: 0,
        cloneFamilies: 0, cloneCoveredRules: 0, cloneMaxSize: 0, idSkillDefId: 0, idHasCard: 0,
        soleTotalGE1: 0, doubleDice: 0, mulliganBoilerplate: 0, reasonChars: 0,
      }
      groups.set(key, g)
    }
    g.trees++
    g.rules += s.rules ?? 0
    g.crossScopeGroups += s.crossScopeGroups ?? 0
    g.crossScopeExtra += s.crossScopeExtra ?? 0
    g.subsetPairs += s.subsetPairs ?? 0
    g.cloneFamilies += s.cloneFamilies ?? 0
    g.cloneCoveredRules += s.cloneCoveredRules ?? 0
    g.cloneMaxSize = Math.max(g.cloneMaxSize, s.cloneMaxSize ?? 0)
    g.idSkillDefId += s.idSkillDefId ?? 0
    g.idHasCard += s.idHasCard ?? 0
    g.soleTotalGE1 += s.soleTotalGE1 ?? 0
    g.doubleDice += s.doubleDice ?? 0
    g.mulliganBoilerplate += s.mulliganBoilerplate ?? 0
    g.reasonChars += s.reasonChars ?? 0
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      cloneCoverageRate: g.rules > 0 ? g.cloneCoveredRules / g.rules : null,
      charsPerRule: g.rules > 0 ? g.reasonChars / g.rules : null,
      idRedundancy: g.idSkillDefId + g.idHasCard,
      diceGate: g.soleTotalGE1 + g.doubleDice,
    }))
    .sort((a, b) => `${a.model}|${a.unit}|${a.layer}|${a.label ?? ""}`.localeCompare(`${b.model}|${b.unit}|${b.layer}|${b.label ?? ""}`))
}

/* ─────────────────── 格式化器（需要名称表） ─────────────────── */

/**
 * L1-3/L1-5 K1b：加权 tie-break 的**闭特征词表** → 中文
 * （词表单一来源 = `game-plan-v1.ts` 的 `SCORE_FEATURE_NAMES`；本表只做展示映射，
 *  域外名字原样显示，绝不抛错）。
 */
const SCORE_FEATURE_CN = {
  preview_damage: "裸伤害",
  clamped_damage: "clamp 伤害",
  cost: "费用",
  kills: "斩杀",
  clamped_kills: "clamp 斩杀",
  prefer_reaction: "偏好反应",
  declared_value: "价值表取值",
  discard_rank: "调和弃牌名次",
}

/**
 * `then.scoreWeights` → 人话（L1-3/L1-5 K1b）。**只声明不渲染**是错的：
 * `{clamp: true}` / `{cost: -1}` 都会改变候选择优（伤害口径 / 贵牌降权），
 * 且 `then` 逐字进规则身份 ⇒ 这类改动会以「＋新增 / −删除」出现，卡片上必须能看到。
 * 缺键（旧产物）⇒ null，调用方不画、不占位。
 */
export function scoreWeightsTextOf(sw) {
  if (!sw || typeof sw !== "object" || Array.isArray(sw)) return null
  const parts = []
  if (typeof sw.damage === "number") parts.push(`伤害×${sw.damage}`)
  if (sw.clamp === true) parts.push("按剩余 HP clamp")
  if (typeof sw.cost === "number") parts.push(`费用×${sw.cost}`)
  if (typeof sw.killBonus === "number") parts.push(`斩杀×${sw.killBonus}`)
  for (const f of Array.isArray(sw.feature) ? sw.feature : []) {
    if (!f || typeof f.name !== "string") continue
    parts.push(`${SCORE_FEATURE_CN[f.name] ?? f.name}×${f.weight}`)
  }
  if (!parts.length) return "加权 tie-break（全部走隐式权重）"
  return `加权 ${parts.join(" · ")}`
}

/** 构造一组依赖名称表的格式化器；names 形如 { "322007": ["提米","card"] } */
export function createFormatters(names) {
  /** 「显示原始 id」开关：开启后所有名称后附 (defId)，便于与原始 JSON 对照 */
  let rawIds = false
  const idName = (id) => {
    const rec = names?.[String(id)]
    if (!rec) return `#${id}`
    return rawIds ? `${rec[0]}(${id})` : rec[0]
  }
  const idKind = (id) => names?.[String(id)]?.[1] ?? null

  const ctx = { idName, idKind }

  /** 字段 → { label, cat, id?, dyn? } */
  const fieldInfo = (field) => {
    if (typeof field !== "string" || field === "") return { label: String(field ?? ""), cat: "process" }
    for (const [re, build] of FIELD_RULES) {
      const m = re.exec(field)
      if (m) {
        const [label, cat, id] = build(m, ctx)
        return { label, cat, id, field }
      }
    }
    return { label: field, cat: "process", field, unknown: true }
  }

  const valueText = (value) => {
    if (typeof value === "string" && value.startsWith("$")) {
      return { text: `同场 ${fieldInfo(value.slice(1)).label}`, dyn: true }
    }
    if (typeof value === "boolean") return { text: value ? "是" : "否" }
    if (value === null || value === undefined) return { text: "未定义" }
    return { text: String(value) }
  }

  /** 单条 when 条件 → 渲染描述 */
  const condition = (cond) => {
    // F4 析取组：整组当一项渲染，成员递归格式化
    if (isAnyOfCond(cond)) {
      const members = cond.anyOf.map(condition)
      return {
        anyOf: members,
        label: "",
        cat: members[0]?.cat ?? "process",
        op: "",
        val: { text: "" },
        dyn: members.some((m) => m.dyn),
        raw: `anyOf( ${members.map((m) => m.raw).join("  ∨  ")} )`,
        field: null,
      }
    }
    const info = fieldInfo(cond?.field)
    const val = valueText(cond?.value)
    return {
      label: info.label,
      cat: info.cat,
      op: OP_CN[cond?.op] ?? String(cond?.op ?? ""),
      val,
      dyn: Boolean(info.unknown) || Boolean(val.dyn),
      raw: `${cond?.field} ${cond?.op} ${stableStringify(cond?.value)}`,
      field: cond?.field,
    }
  }

  /** then → 渲染描述 */
  const action = (then) => {
    // 缺 then（例如被误当成规则渲染的 opening 条目）——给明确文案，不要 "unknown unknown"
    if (!then || typeof then !== "object" || typeof then.action_case !== "string") {
      return { kind: "none", label: "（无动作规格）", parts: [], target: null, mods: [], iconId: null, icon: null, raw: stableStringify(then ?? null) }
    }
    const t = then
    const kind = t.action_case
    const parts = []
    let target = null
    if (kind === "useSkill") {
      if (t.skill_def_id != null) parts.push(idName(t.skill_def_id))
      if (t.skill_type) parts.push(SKILL_TYPE_CN[t.skill_type] ?? t.skill_type)
      if (t.skill_def_id == null && !t.skill_type) parts.push("任意技能")
    } else if (kind === "playCard") {
      if (t.card_def_id != null) parts.push(`「${idName(t.card_def_id)}」`)
      else if (t.card_tag) parts.push(`${TAG_CN[t.card_tag] ?? t.card_tag} 类牌`)
      else parts.push("任意牌")
    } else if (kind === "switchActive") {
      // target = 目标角色 defId（数字）或语义槽位（字符串）。**只在这里渲染一次**：
      // 早期版本另走下方的通用 `target` 分支，于是同一目标被画成「→ 」+「目标 「X」」两遍。
      if (t.target != null) parts.push(`→ ${typeof t.target === "number" ? `「${idName(t.target)}」` : t.target}`)
      else parts.push("→ 任意角色")
    } else {
      // schema 之外的 action_case：原样显示该值（label 已是它，parts 不再重复）
      parts.push(ACTION_CN[kind] ?? "")
    }
    if (t.target != null && kind !== "switchActive") {
      if (typeof t.target === "number") target = `目标 ${idName(t.target)}`
      else target = `目标 ${t.target}`
    }
    const mods = []
    if (t.kills) mods.push("需击倒")
    if (t.damage_min != null) mods.push(`伤害 ≥ ${t.damage_min}`)
    if (t.prefer_reaction?.length) mods.push(`偏好反应 ${t.prefer_reaction.map((r) => REACTION_CN[r] ?? r).join("/")}`)
    if (t.card_tag && t.card_def_id == null) mods.push(`tag=${TAG_CN[t.card_tag] ?? t.card_tag}`)
    if (t.require_tag) mods.push(`需 tag=${TAG_CN[t.require_tag] ?? t.require_tag}`)
    // skill_type 已在 parts 里（useSkill 分支），这里不再重复
    // 无效化逃生口（2026-09-19 费用修正传递 P1/c3）：显式 true 才画——缺省与 false 同义
    if (t.allow_effectless === true) mods.push("放行无效化候选")
    // L1-3/L1-5 K1b 加权 tie-break：声明了就画（`{}` 也画——它显式宣告"全走隐式权重"）
    const swText = scoreWeightsTextOf(t.scoreWeights)
    if (swText) mods.push(swText)
    // 缩略图锚点：能指名道姓的那个 defId（技能 > 卡牌；switchActive 的数字 target 也算）
    const iconId =
      kind === "useSkill"
        ? (t.skill_def_id ?? null)
        : kind === "playCard"
          ? (t.card_def_id ?? null)
          : typeof t.target === "number"
            ? t.target
            : null
    const icon = ACTION_ICON[kind] ?? null
    return { kind, label: ACTION_CN[kind] ?? kind, parts: parts.filter(Boolean), target, mods, iconId, icon, raw: stableStringify(t) }
  }

  /** 规则 → 过滤用文本 */
  /** 单个条件（含 anyOf 组）→ 检索用文本 */
  const condText = (c) =>
    isAnyOfCond(c)
      ? c.anyOf.map((m) => `${m.field} ${m.op} ${stableStringify(m.value)}`).join(" | ")
      : `${c?.field} ${c?.op} ${stableStringify(c?.value)}`

  const ruleText = (rule) => {
    const conds = (rule?.when ?? []).map(condText).join(" ")
    const a = action(rule?.then)
    const flags = [...(rule?.sets ?? []), ...(rule?.setsTurn ?? [])].join(" ")
    return `${rule?.priority} ${conds} ${a.label} ${a.parts.join(" ")} ${a.target ?? ""} ${a.mods.join(" ")} ${flags} ${rule?.reason ?? ""}`.toLowerCase()
  }

  return { idName, idKind, fieldInfo, condition, action, valueText, ruleText, condText, setRawIds: (v) => { rawIds = Boolean(v) } }
}

/* ══════════════════ 脚本台账（option sequences · P1/P2）══════════════════

   数据契约：`script-ledger.contract.md`（**冻结**）。
     §2   = CompactScriptLedger（= manifest 的 `tree.scriptLedger`）
     §3   = 三个比率的分子分母
     §5.1 = 下面这段导出的**纯函数名**（smoke.mjs 直接 import；名字逐字冻结）

   纪律（与契约 §0 同）：判据的唯一来源是 TS 侧（`mesh-stats.ts` 的
   `collectMeshStatics` + `aggregateMeshTraces`、`rule-key.ts` 的 `formatRuleKey`、
   `game-plan-v2.ts` 的 schema 与事件词表）。本段只做两件事：
     ① 把契约形状翻成展示描述符（纯函数，**不碰 DOM、不读全局 state**）；
     ② 提供形状容错（老索引没有 `tree.scriptLedger` ⇒ 一律 null，不按「空」降级）。
   任何判据级改动都必须回到 TS 侧改，不在这里重写。

   形状容错：纯函数同时接受**契约原文**（snake_case：`on_step_miss` /
   `on_checkpoint_fail` / `step_miss` / `checkpoint_fail_frozen`…）与**会话内归一**
   形状（camelCase，见 `scriptOf()`）——两种都是本仓库真实存在的中间形态。
   ───────────────────────────────────────────────────────────────────────── */

/** `ScriptEventV2`（game-plan-v2.ts：P2 六值封闭）→ 中文 */
const SCRIPT_EVENT_CN = {
  advance: "推进",
  restart: "循环复位",
  exhausted: "脚本耗尽",
  step_miss: "步零命中",
  abort: "脚本作废",
  checkpoint_fail: "门槛未过",
}
/** `SCRIPT_EVENT_CN` 的展示序（**不是** trace 里的先后）：先结果、后让位、最后终态 */
const SCRIPT_EVENT_ORDER = ["advance", "restart", "step_miss", "checkpoint_fail", "abort", "exhausted"]

/** `ScriptPolicyV2` → 中文。两个策略集合**不对称**（next-step 只对 then、skip-step 只对 checkpoint） */
const SCRIPT_POLICY_CN = {
  "fallback-to-rules": "交回规则链（游标冻结）",
  "skip-step": "同拍滑到下一步",
  "next-step": "跳过当前步",
  abort: "作废本激活",
}

/** 事件 → 中文标签；未知事件原样返回（不吞、不猜） */
export function scriptEventLabelCn(event) {
  if (event == null || event === "") return ""
  return SCRIPT_EVENT_CN[event] ?? String(event)
}

/** 策略 → 中文标签；缺省（null/undefined）按 schema = `abort` 显示；未知值原样返回 */
export function scriptPolicyLabelCn(policy) {
  if (policy == null || policy === "") return SCRIPT_POLICY_CN.abort
  return SCRIPT_POLICY_CN[policy] ?? String(policy)
}

/** 条件（含 anyOf 组）里的全部 field——骰闸判定只看 field 前缀，不看值 */
function condFieldsOf(cond) {
  if (isAnyOfCond(cond)) return (cond.anyOf ?? []).flatMap(condFieldsOf)
  return typeof cond?.field === "string" ? [cond.field] : []
}

/** 契约的骰费可用性闸：`checkpoint` 里有 ≥1 条 field 以 `dice.` 开头的条件 */
function hasDiceGateOf(step) {
  return (Array.isArray(step?.checkpoint) ? step.checkpoint : []).some((c) => condFieldsOf(c).some((f) => f.startsWith("dice.")))
}

/** 会话内归一 → 策略取值（两种键名都认） */
const policyOf = (step, camel, snake) => step?.[camel] ?? step?.[snake] ?? null

/** 意图 → 归一化脚本（契约原文的 snake_case 键在这里收口）；无 `steps` 返回 null */
export function scriptOf(intent) {
  const raw = intent?.script
  const steps = Array.isArray(raw?.steps) ? raw.steps : []
  if (!steps.length) return null
  const after = raw?.after_exhausted
  return {
    steps: steps.map((s, i) => ({
      idx: i,
      id: typeof s?.id === "string" && s.id ? s.id : null,
      checkpoint: Array.isArray(s?.checkpoint) ? s.checkpoint : [],
      then: s?.then && typeof s.then === "object" ? s.then : null,
      reason: typeof s?.reason === "string" ? s.reason : null,
      onStepMiss: policyOf(s, "onStepMiss", "on_step_miss"),
      onCheckpointFail: policyOf(s, "onCheckpointFail", "on_checkpoint_fail"),
      hasDiceGate: hasDiceGateOf(s),
    })),
    // 键面（P1 只有 steps）：缺省 = fallback-to-rules = P1 逐字节行为
    afterExhausted: after === "restart" ? "restart" : after == null ? "fallback-to-rules" : String(after),
  }
}

/** 步级归因键（rule-key.ts 的 `formatRuleKey({scope:"script",…})` 的 canonical 形态） */
function scriptStepKey(intentId, k) {
  return `intent:${intentId}:script:${k}`
}

/** snake_case 事件名 → §2 事件桶的 camelCase 键（**逐字**对应，不是猜） */
const SCRIPT_EVENT_CAMEL = { step_miss: "stepMiss", checkpoint_fail: "checkpointFail" }

/**
 * `stepRows[].events` → 一行中文读数（逐字命中表的「事件」列）。
 *
 * 契约 §2 的 `stepRows[].events` 键是 **camelCase**（`{ advance, stepMiss, checkpointFail, abort }`），
 * 而事件词表 `SCRIPT_EVENT_ORDER` 用 trace 的 **snake_case**（`step_miss` / `checkpoint_fail`）
 * ——这里必须两种都认，否则 `step_miss` / `checkpoint_fail` 两桶恒读 0 被吞掉，页面会把
 * 「门槛未过 83 次（骰费付不起 ⇒ 游标冻结）」画成「—」，正好抹掉 v3 的核心证据。
 *
 * 零桶不显示；全零 / 缺 events ⇒ `"—"`（缺数据与 0 在页面上必须可区分）。
 */
export function scriptStepEventTextOf(events) {
  const ev = events && typeof events === "object" ? events : {}
  const parts = []
  for (const e of SCRIPT_EVENT_ORDER) {
    const n = ev[e] ?? ev[SCRIPT_EVENT_CAMEL[e]] ?? 0
    if (typeof n === "number" && n > 0) parts.push(`${scriptEventLabelCn(e)} ${n}`)
  }
  return parts.length ? parts.join(" · ") : "—"
}

/**
 * `tree.scriptLedger`（§2 的 CompactScriptLedger）→ 对象 | null。
 *
 * **不按「空 = 无脚本」降级**（契约 §2）：无脚本面的树根本不写这个键，老索引读侧
 * 必须拿到 null 而不是 `{}`。因此只做「是不是对象」这一层校验，缺键/非对象 ⇒ null。
 * 是否渲染由调用方看 `declared`（§2：无脚本面的树不写键，故 `declared` 只在有键时出现）。
 */
export function scriptLedgerOf(tree) {
  const led = tree?.scriptLedger
  if (!led || typeof led !== "object" || Array.isArray(led)) return null
  return led
}

/**
 * 事件账 → 三个比率（契约 §3，**逐字复刻 REPORT.md §3 的表**，不得自创）。
 *
 *   stepMissRate       = stepMiss / E
 *   yieldRate（让位总量%）= (stepMiss + checkpointFailFrozen) / E
 *   advanceRestartRate（推进量%）= (advance + restart) / E
 *   E = §2 的 `events`（Σ|entry.script.events[]|，缺 `events[]` 的条目计 1）
 *
 * - `checkpointFailSkip` **不计让位**（设计内滑动）；`exhausted` / `abort` 照实计数但不进比率。
 * - `E === 0`（或没有事件账）⇒ 三个比率一律 `null`（渲染 n/a）——**不是 0**。
 * - 入参可以是 §2 的 `eventTotals`，也可以是整个 ledger（自动下钻 `.eventTotals`，
 *   分母仍取 ledger 顶层的 `events`）。
 */
export function scriptRatesOf(eventTotals) {
  const outer = eventTotals && typeof eventTotals === "object" ? eventTotals : {}
  const t = outer.eventTotals && typeof outer.eventTotals === "object" ? outer.eventTotals : outer
  const pick = (...keys) => {
    for (const k of keys) if (typeof t[k] === "number" && Number.isFinite(t[k])) return t[k]
    return 0
  }
  const advance = pick("advance")
  const restart = pick("restart")
  const exhausted = pick("exhausted")
  const stepMiss = pick("stepMiss", "step_miss")
  const abort = pick("abort")
  const checkpointFail = pick("checkpointFail", "checkpoint_fail")
  const frozen = pick("checkpointFailFrozen", "checkpoint_fail_frozen")
  const skip = pick("checkpointFailSkip", "checkpoint_fail_skip")
  // 分母优先取显式 `events`（契约 §2 的口径），缺则按六个事件桶求和
  const events = typeof outer.events === "number" && Number.isFinite(outer.events) ? outer.events : null
  const E = events ?? advance + restart + exhausted + stepMiss + abort + checkpointFail
  if (!(E > 0)) return { yieldRate: null, advanceRestartRate: null, stepMissRate: null }
  return {
    yieldRate: (stepMiss + frozen) / E,
    advanceRestartRate: (advance + restart) / E,
    stepMissRate: stepMiss / E,
  }
}

/** 事件账 → 六个桶的规范读数（缺键按 0；`checkpointFail*` 不重复计入 `checkpointFail`） */
function scriptEventTotalsOf(eventTotals) {
  const outer = eventTotals && typeof eventTotals === "object" ? eventTotals : {}
  const t = outer.eventTotals && typeof outer.eventTotals === "object" ? outer.eventTotals : outer
  const n = (...keys) => {
    for (const k of keys) if (typeof t[k] === "number" && Number.isFinite(t[k])) return t[k]
    return 0
  }
  return {
    advance: n("advance"),
    restart: n("restart"),
    stepMiss: n("stepMiss", "step_miss"),
    checkpointFail: n("checkpointFail", "checkpoint_fail"),
    checkpointFailFrozen: n("checkpointFailFrozen", "checkpoint_fail_frozen"),
    checkpointFailSkip: n("checkpointFailSkip", "checkpoint_fail_skip"),
    abort: n("abort"),
    exhausted: n("exhausted"),
  }
}

/**
 * 脚本步 → **纯展示描述符**（无 DOM）。契约 §5.1 冻结名。
 *
 * 默认只描述 `checkpoint`（= §5 的「checkpoint 条件 chips」）：骰闸 `dice.*` 单列
 * 一类（`kind:"dice"`）以便单独配色。`step.checkpoint` 省略 / `[]` ⇒ 一条
 * `kind:"taut"`（恒真门槛，校验 #20b 的恒真步）。
 *
 * opts（都可空，缺省不炸）：
 *   - `fmt`       已有格式化器（createFormatters 的产物）；缺省用空名称表现造一个
 *   - `then:true` 追加一条 `kind:"then"`（then 的 DOM 渲染走既有 `actionNode`，这个只为纯函数单测/摘要）
 *   - `policy:true` 追加两条 `kind:"policy"`（on_step_miss / on_checkpoint_fail 的中文标签）
 *
 * @returns {{kind:"dice"|"cond"|"taut"|"then"|"policy", text:string, cls:string, title:string}[]}
 */
export function scriptStepChipsOf(step, opts = {}) {
  const fmt = opts?.fmt ?? createFormatters(opts?.names ?? {})
  const out = []
  const cps = Array.isArray(step?.checkpoint) ? step.checkpoint : []
  if (!cps.length) {
    out.push({
      kind: "taut",
      text: "恒真（无门槛）",
      cls: "chip cat-process script-taut",
      title: "checkpoint 省略 / [] ⇒ 本步恒可进入（validate #20b 的恒真步）",
    })
  } else {
    for (const c of cps) {
      const dice = condFieldsOf(c).some((f) => f.startsWith("dice."))
      const d = fmt.condition(c)
      const text = d.anyOf
        ? `任一(${d.anyOf.map((m) => `${m.label} ${m.op} ${m.val.text}`.trim()).join(" 或 ")})`
        : `${d.label} ${d.op} ${d.val.text}`.trim()
      out.push({
        kind: dice ? "dice" : "cond",
        text,
        cls: `chip cat-${dice ? "dice" : d.cat}${d.dyn ? " dyn" : ""}${dice ? " script-dice-gate" : ""}`,
        title: dice
          ? `${d.raw}\n骰费可用性闸（骨架 v3）：本步自带的付费检查。checkpoint 不全真 ⇒ 按 on_checkpoint_fail 冻结/滑动，**不记 thenMiss**`
          : d.raw,
      })
    }
  }
  if (opts?.then === true) {
    const a = fmt.action(step?.then)
    out.push({
      kind: "then",
      text: `${a.label} ${a.parts.join(" ")}`.trim() + (a.mods.length ? `（${a.mods.join(" · ")}）` : ""),
      cls: `act ${a.kind} script-then`,
      title: `THEN ${a.raw}`,
    })
  }
  if (opts?.policy === true) {
    out.push({
      kind: "policy",
      text: `零命中→${scriptPolicyLabelCn(policyOf(step, "onStepMiss", "on_step_miss"))}`,
      cls: "chip script-policy script-policy-miss",
      title: "on_step_miss：checkpoint 全真但 then 零命中时的行为（缺省 abort）",
    })
    out.push({
      kind: "policy",
      text: `门槛未过→${scriptPolicyLabelCn(policyOf(step, "onCheckpointFail", "on_checkpoint_fail"))}`,
      cls: "chip script-policy script-policy-cpf",
      title: "on_checkpoint_fail：轮到此步时 checkpoint 不全真时的行为（缺省 abort）",
    })
  }
  return out
}

/**
 * 逐意图静态告警（契约 §5「静态告警」）。四个 code 封闭：
 *
 *   - `restart-no-horizon`（warn）  validate #20d：`after_exhausted:"restart"` 且
 *     `intent.horizon.max == null` ⇒ 没有动作数硬顶，理论可无限循环；
 *   - `pinned-skill`（warn）        有步 pin 了 `then.skill_def_id` ⇒ re-pinning 信号
 *     （骨架 v3 要求用 `skill_type`，pin 死 defId 会在换卡面/换技能时失配）；
 *   - `dice-gate`（info）           N 个步带骰费可用性闸（骨架 v3 的充电步形态）；
 *   - `tautological-checkpoint`（info） N 个步的 checkpoint 省略 / []（恒真）。
 *
 * @param intent 计划原文的意图对象（`id` / `script` / `horizon`）
 * @param ledger §2 的 CompactScriptLedger（用于与索引侧的 `restartNoHorizon` 对账）
 * @returns {{code:"restart-no-horizon"|"pinned-skill"|"dice-gate"|"tautological-checkpoint", level:"warn"|"info", text:string}[]}
 */
export function scriptLedgerWarningsOf(intent, ledger) {
  const out = []
  const id = intent?.id == null ? "" : String(intent.id)
  const steps = Array.isArray(intent?.script?.steps) ? intent.script.steps : []
  const restart = intent?.script?.after_exhausted === "restart"
  const noHorizonMax = intent?.horizon?.max == null
  const ledgerWarned = Array.isArray(ledger?.restartNoHorizon) && id !== "" && ledger.restartNoHorizon.map(String).includes(id)

  if ((restart || ledgerWarned) && noHorizonMax) {
    out.push({
      code: "restart-no-horizon",
      level: "warn",
      text: `意图「${id}」after_exhausted="restart"（游标归零重跑）但没有 horizon.max——唯一的动作数硬顶缺位，理论可无限循环（validate #20d）`,
    })
  }
  const pinned = steps.filter((s) => s?.then?.skill_def_id != null)
  if (pinned.length) {
    out.push({
      code: "pinned-skill",
      level: "warn",
      text: `${pinned.length}/${steps.length} 个步 pin 了 then.skill_def_id（${pinned.map((s) => s?.id ?? "?").join("、")}）——骨架 v3 要求用 skill_type，pin 死 defId 是 re-pinning 信号`,
    })
  }
  const dice = steps.filter((s) => hasDiceGateOf(s))
  if (dice.length) {
    out.push({
      code: "dice-gate",
      level: "info",
      text: `${dice.length}/${steps.length} 个步带骰费可用性闸（checkpoint 里有 dice.* 条件）——门槛未过按 on_checkpoint_fail 冻结/滑动`,
    })
  }
  const taut = steps.filter((s) => !(Array.isArray(s?.checkpoint) ? s.checkpoint : []).length)
  if (taut.length) {
    out.push({
      code: "tautological-checkpoint",
      level: "info",
      text: `${taut.length}/${steps.length} 个步的 checkpoint 省略 / []（恒真门槛）`,
    })
  }
  return out
}

/* ────────────────────────── 状态 ────────────────────────── */

const state = {
  manifest: null,
  names: {},
  shareId: {},
  data: null, // 当前数据集
  fmt: null,
  view: "tree",
  // baseMode: "auto"（默认，rN 对比 r(N-1)）| "off"（关闭）| "manual"（用 sel.base 指定）
  sel: { dataset: null, model: null, unit: null, layer: null, label: null, gen: null, base: null, baseMode: "auto", compare: "" },
  showRawIds: false,
  showReasons: true,
  diffOn: true,
  onlyChanges: false,
  filter: "",
  actionFilter: new Set(),
  planCache: new Map(),
  sidebarCollapsed: false,
  compareTo: null, // 并排对比：`<model>`（旧式）或 `form:<treeKey>`（同代另一形态）
  /** 索引里已知可用的图标资产（manifest.assets；缺失时全部退化为纯文字，不 404） */
  assetCards: new Set(),
  assetSvg: new Set(),
  /** 实战证据（evidence.json，按需拉一次全量，含逐规则命中表） */
  evidence: null,
  evidencePromise: null,
  /**
   * L1 批次的**对局读数 + 反思产物**（batch-readings.json，按需拉一次，按 planId 挂回）。
   * 与 evidence.json 同纪律：缺文件（老产物没跑过索引重建）⇒ 静默降级为 `{}`，
   * 所有依赖它的渲染分支走「整节不渲染」而不是「显示 0」。
   */
  batchReadings: null,
  batchPromise: null,
  /** 「实战命中」在规则卡上标出（有证据的树才有效） */
  showHits: true,
  /** 侧栏搜索过滤 */
  navFilter: "",
  /** 主题模式："auto" | "light" | "dark" */
  theme: "auto",
  /** V3 轨迹图横轴："cumulativeGames" | "cumulativeTokens" */
  v3TrajAxis: "cumulativeGames",
  /** 流程图视图状态（Plan A：图标主导画布 + 悬停 Popover + 点击详情抽屉） */
  flowZoom: 1,
  flowCompact: true,
  flowSelectedId: null,
}

/* ────────────────────────── 工具 ────────────────────────── */

const el = (tag, cls, ...children) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  for (const child of children) {
    if (child == null) continue
    if (typeof Node !== "undefined" && child instanceof Node) n.appendChild(child)
    else n.appendChild(document.createTextNode(String(child)))
  }
  return n
}
const $ = (id) => document.getElementById(id)
const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild) }

/* ── 图标（可选资产；缺资产时全部退化为无图标，绝不留破图）─────────────────
   卡面 .webp 由 build-manifest 从 ui_assets/icon 或 card_images 同步到
   `_viewer/assets/card/<defId>.webp`，并在 manifest.assets.cards 里登记可用集合；
   矢量图 .svg 同样。渲染前先查集合，不在集合里就完全不发这个 <img>。
   ───────────────────────────────────────────────────────────────────── */

const LIGHT_SVG_ICONS = new Set(["Exit", "Unknown", "RoundTurnBlue", "RoundTurnYellow", "CardFrameSummon"])
const DARK_SVG_ICONS = new Set(["HistoryIcon"])

/** 卡/技能/角色 defId 的小图标；`size` ∈ sm|md|lg。不在可用集合里返回 null */
function cardIcon(id, { size = "sm", title = null } = {}) {
  if (id == null || !state.assetCards.has(Number(id))) return null
  const kind = state.names?.[String(id)]?.[1] ?? null
  const img = el("img", `cicon cicon-${size}${kind === "skill" ? " is-skill" : ""}`)
  img.src = `./assets/card/${Number(id)}.webp`
  img.alt = ""
  img.loading = "lazy"
  img.decoding = "async"
  if (title) img.title = title
  return img
}

/** 矢量图标；name 不在可用集合里返回 null */
function svgIcon(name, { cls = "", size = "sm", title = null } = {}) {
  if (!name || !state.assetSvg.has(name)) return null
  const contrastCls = LIGHT_SVG_ICONS.has(name) ? "is-light-svg" : DARK_SVG_ICONS.has(name) ? "is-dark-svg" : ""
  const img = el("img", `sicon sicon-${size} ${contrastCls} ${cls}`.trim())
  img.src = `./assets/svg/${name}.svg`
  img.alt = ""
  if (title) img.title = title
  return img
}

/** 把图标前缀挂到一个已有节点上（返回原节点，链式用） */
function withIcon(node, icon) {
  if (icon) node.prepend(icon)
  return node
}

/** 条件字段 → 骰子元素（`dice.pyro` / `dice.pyro+omni`）；非骰子字段返回 null */
function diceElementOf(field) {
  const m = /^dice\.(\w+?)(?:\+omni)?$/.exec(String(field ?? ""))
  return m ? m[1] : null
}

/** 原样取 JSON（相对于本文档，用于 bootstrap 文件 manifest/names/share-id） */
async function fetchRaw(url) {
  const res = await fetch(url, { cache: "no-cache" })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url}`)
  return res.json()
}

/** 取 plan JSON：relPath 相对 output/ 根，故先拼 manifest.base（查看器目录的上一级） */
async function fetchJson(rel) {
  return fetchRaw((state.manifest.base ?? "../") + rel)
}

async function loadPlan(rel) {
  if (state.planCache.has(rel)) return state.planCache.get(rel)
  const p = fetchJson(rel)
  state.planCache.set(rel, p)
  return p
}

/* ──────────────────── 手动导入计划 JSON（索引没覆盖时的入口）────────────────────
   为什么需要：自动发现只认已知的目录形态（`plans/` / `portfolios/` / `battles/` /
   内容探针 / 根锚 run 目录）。实验产物的目录层次一直在长，新形态落地到「发现规则跟上」
   之间有空窗；这一节让用户直接把计划文件拖进来查看，不依赖索引、不依赖重建。

   纪律（与查看器其余部分一致）：
   - 导入的树**不伪装成索引里的树**：`tree.imported === true`，树上打一条横幅，
     说明它没有实战证据 / 冗余统计 / 代际对比（有就显示，没有不编）。
   - 解析失败按文件逐条报错，绝不因为一个坏文件让整页挂掉。
   - 支持单个计划（GamePlanV1 / GamePlanV2）与组合稿（`portfolio.json`：`generalPlan`
     是「卡组序号 → 计划」的对象；`singles[]` 只有 `planRef` 引用、没有内联正文，
     所以只导入内联的 `singles[].plan`，其余跳过并提示）。
   ───────────────────────────────────────────────────────────────────────── */

const IMPORT_DATASET_ID = "手动导入"

/** `build-manifest.mjs` 的 `summarize()` 在浏览器侧的最小同口径实现（只算 UI 读到的字段） */
export function summarizeImportedPlan(plan) {
  const rules = Array.isArray(plan?.rules) ? plan.rules : []
  const phases = Array.isArray(plan?.phases) ? plan.phases : []
  const intents = Array.isArray(plan?.intents) ? plan.intents : []
  const opening = plan?.opening ?? {}
  const allRules = [...rules, ...phases.flatMap((p) => (Array.isArray(p?.rules) ? p.rules : [])), ...intents.flatMap((i) => (Array.isArray(i?.rules) ? i.rules : []))]
  const pred = plan?.predictions ?? {}
  const hpCount = (hp) =>
    hp && typeof hp === "object"
      ? (Array.isArray(hp.protect) ? hp.protect.length : 0) +
        (Array.isArray(hp.preferDiscard) ? hp.preferDiscard.length : 0) +
        (Array.isArray(hp.latePlayMaxRound) ? hp.latePlayMaxRound.length : 0)
      : 0
  const handPolicyEntries = hpCount(plan?.handPolicy) + intents.reduce((n, i) => n + hpCount(i?.handPolicy), 0)
  const stageCounts = { opening: 0, convert: 0, close: 0, unlabeled: 0 }
  for (const i of intents) {
    if (i?.phaseClass === "opening" || i?.phaseClass === "convert" || i?.phaseClass === "close") stageCounts[i.phaseClass]++
    else stageCounts.unlabeled++
  }
  const hasStageClasses = stageCounts.opening + stageCounts.convert + stageCounts.close > 0
  const ls = plan?.localSearch && typeof plan.localSearch === "object" ? plan.localSearch : null
  return {
    planId: plan?.planId ?? null,
    parentPlanId: plan?.parentPlanId ?? null,
    createdAt: plan?.createdAt ?? null,
    author: plan?.author ?? null,
    gameVersion: plan?.context?.gameVersion ?? null,
    opponentKind: plan?.context?.opponent?.kind ?? null,
    opponentDeckCode: plan?.context?.opponent?.deckCode ?? null,
    deckCode: plan?.context?.deckCode ?? null,
    sampling: plan?.sampling ?? null,
    form: plan?.version === "GamePlanV2" ? "V2" : "V1",
    planVersion: plan?.version ?? null,
    predictions: {
      winRateEstimate: pred.winRateEstimate ?? null,
      expectedRounds: pred.expectedRounds ?? null,
      confidence: pred.confidence ?? null,
      keyThreats: Array.isArray(pred.keyThreats) ? pred.keyThreats : [],
    },
    counts: {
      rules: rules.length,
      phases: phases.length,
      phaseRules: phases.reduce((n, p) => n + (Array.isArray(p?.rules) ? p.rules.length : 0), 0),
      intents: intents.length,
      intentRules: intents.reduce((n, i) => n + (Array.isArray(i?.rules) ? i.rules.length : 0), 0),
      intentEdges: intents.reduce((n, i) => n + (Array.isArray(i?.next) ? i.next.length : 0), 0),
      scriptIntents: intents.filter((i) => Array.isArray(i?.script?.steps) && i.script.steps.length > 0).length,
      scriptSteps: intents.reduce((n, i) => n + (Array.isArray(i?.script?.steps) ? i.script.steps.length : 0), 0),
      chooseActive: Array.isArray(opening.chooseActive) ? opening.chooseActive.length : 0,
      mulligan: Array.isArray(opening.mulligan) ? opening.mulligan.length : 0,
      reroll: Array.isArray(opening.reroll) ? opening.reroll.length : 0,
      conditions: allRules.reduce((n, r) => n + (Array.isArray(r?.when) ? r.when.length : 0), 0),
      valuesKeys: plan?.values && typeof plan.values === "object" ? Object.keys(plan.values).length : 0,
      budgetEntries: Array.isArray(plan?.budget?.perTurn) ? plan.budget.perTurn.length : 0,
      scoreWeights: allRules.filter((r) => r?.then?.scoreWeights != null).length,
      defeatChooseActive: Array.isArray(plan?.onDefeatChooseActive) ? plan.onDefeatChooseActive.length : 0,
      rerollBuckets: (Array.isArray(opening.reroll) ? opening.reroll : []).filter((r) => Array.isArray(r?.buckets) && r.buckets.length > 0).length,
      handPolicyEntries,
      phaseClassIntents: stageCounts.opening + stageCounts.convert + stageCounts.close,
      earlyEndIntents: intents.filter((i) => i?.allowEarlyEndForInitiative === true).length,
      localSearchEnabled: ls?.enabled === true ? 1 : 0,
    },
    ...(hasStageClasses ? { v4StageCoverage: stageCounts } : {}),
    ...(ls
      ? {
          localSearch: {
            enabled: Boolean(ls.enabled),
            triggers: Array.isArray(ls.triggers) ? ls.triggers : [],
            maxDepth: ls.maxDepth ?? null,
            beamWidth: ls.beamWidth ?? null,
            maxNodes: ls.maxNodes ?? null,
            overrideMargin: ls.overrideMargin ?? null,
            includeOpponentReply: Boolean(ls.includeOpponentReply),
          },
        }
      : {}),
    fallback: plan?.fallback?.policy ?? null,
  }
}

/** 像不像一棵计划树（宽松判据；只挡明显不是计划的东西，宁可放进来让人看） */
export function looksLikePlan(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false
  if (typeof doc.version === "string" && /^GamePlan/.test(doc.version)) return true
  return ["rules", "phases", "intents", "opening", "predictions"].some((k) => k in doc)
}

/**
 * 把一个导入文件的文档拆成若干「计划条目」。
 * 返回 `{ entries: [{ plan, layer, label, unit, note }], skipped: [string] }`。
 */
export function importedDocToEntries(doc, fileName) {
  const entries = []
  const skipped = []
  const stem = String(fileName ?? "plan").replace(/\.json$/i, "")

  // 组合稿：generalPlan = { "<序号>": <plan> }；singles[] 一般只有 planRef（无正文）
  if (doc && typeof doc === "object" && doc.generalPlan && typeof doc.generalPlan === "object") {
    const keys = Object.keys(doc.generalPlan)
    for (const k of keys) {
      const p = doc.generalPlan[k]
      if (!looksLikePlan(p)) continue
      entries.push({ plan: p, layer: "general", label: `${stem}.g${k}`, unit: stem, note: `组合稿 generalPlan[${k}]` })
    }
    for (const s of Array.isArray(doc.singles) ? doc.singles : []) {
      if (looksLikePlan(s?.plan)) {
        entries.push({ plan: s.plan, layer: "single", label: `${stem}.${s.label ?? s.name ?? "single"}`, unit: stem, note: "组合稿 singles[] 内联计划" })
      } else if (s?.planRef) {
        skipped.push(`singles[${s.label ?? "?"}] 只有 planRef（${String(s.planRef).slice(0, 12)}…），文件里没有计划正文`)
      }
    }
    if (!entries.length && !skipped.length) skipped.push("generalPlan 里没有可识别的计划")
    return { entries, skipped }
  }

  // 单棵计划：`plan.side0.json` 这类归档名也照收（文件名只用来做标签）
  if (looksLikePlan(doc)) {
    const side = /\.side(\d+)\.json$/i.exec(String(fileName ?? ""))
    return { entries: [{ plan: doc, layer: "general", label: stem, unit: stem, note: side ? `对局归档 side${side[1]}` : null }], skipped }
  }
  return { entries, skipped: ["不是可识别的计划 JSON（既没有 GamePlan 版本键，也没有 rules/phases/intents/opening）"] }
}

/** 把导入的计划挂成一个虚拟数据集（覆盖上一次导入；不写进 manifest，不参与 hash 路由） */
function mountImportDataset(entries, sourceLabel) {
  const trees = entries.map((e, i) => {
    const rel = `imported://${i}/${encodeURIComponent(e.label)}`
    state.planCache.set(rel, Promise.resolve(e.plan))
    const summary = summarizeImportedPlan(e.plan)
    const deck = summary.deckCode ? decodeDeck(summary.deckCode) : null
    return {
      key: `${IMPORT_DATASET_ID}|${e.unit}|${e.label}`,
      dataset: IMPORT_DATASET_ID,
      model: "imported",
      authorModel: summary.author ?? "imported",
      version: summary.gameVersion ?? "",
      unit: e.unit,
      layer: e.layer,
      layerLabel: e.layer === "single" ? "Single" : "General",
      label: e.label,
      gen: "手动导入",
      genNum: 0,
      relPath: rel,
      planDir: "",
      form: summary.form,
      planVersion: summary.planVersion,
      formBase: formBaseOfClient(e.unit),
      summary,
      ownDeckCode: summary.deckCode,
      opponentDeckCode: summary.opponentDeckCode,
      opponentCharacters: null,
      appearances: [sourceLabel],
      sourcePair: sourceLabel,
      sourceSide: 0,
      ownCharacters: deck ? deck.characters : null,
      deckName: null,
      imported: true,
    }
  })
  const ds = {
    id: IMPORT_DATASET_ID,
    layout: "plans",
    discovery: { source: "import", plansRoot: ".", contentProbe: false },
    models: [{ id: "imported" }],
    trees,
    generations: ["手动导入"],
    genOrder: ["手动导入"],
    unitMixed: {},
    unitLabels: {},
    imported: true,
  }
  // 不顶掉索引里的数据集：只替换「手动导入」这一项
  const list = (state.manifest.datasets ?? []).filter((d) => d.id !== IMPORT_DATASET_ID)
  state.manifest.datasets = [...list, ds]
  state.data = ds
  state.sel = { ...state.sel, dataset: IMPORT_DATASET_ID, model: "imported", unit: trees[0].unit, layer: trees[0].layer, label: trees[0].label, gen: "手动导入", base: null, baseMode: "off", compare: "" }
  state.compareTo = null
  return ds
}

/** 与 build-manifest 的 formBaseOf 同义：这里只区分 general / single 两种层 */
function formBaseOfClient(unit) {
  return String(unit ?? "").includes("single") ? "single" : "general"
}

/** 读文件 → 解析 → 挂载。逐文件报错，绝不整体失败。 */
export async function importPlanFiles(files) {
  const list = [...(files ?? [])]
  if (!list.length) return
  const entries = []
  const problems = []
  for (const f of list) {
    let text
    try {
      text = await f.text()
    } catch (err) {
      problems.push(`${f.name}：读取失败（${err?.message ?? err}）`)
      continue
    }
    let doc
    try {
      doc = JSON.parse(text)
    } catch (err) {
      problems.push(`${f.name}：JSON 解析失败（${err?.message ?? err}）`)
      continue
    }
    const { entries: es, skipped } = importedDocToEntries(doc, f.name)
    if (!es.length) problems.push(`${f.name}：${skipped.join("；") || "没有可用计划"}`)
    else {
      entries.push(...es)
      for (const s of skipped) problems.push(`${f.name}：${s}`)
    }
  }
  if (!entries.length) {
    toast(`导入失败：${problems.slice(0, 3).join(" / ")}`, "bad")
    return
  }
  mountImportDataset(entries, list.map((f) => f.name).join(", "))
  syncControls()
  renderSidebar()
  renderMain()
  const msg = `已导入 ${entries.length} 棵树（${list.length} 个文件）` + (problems.length ? ` · ${problems.length} 条提示` : "")
  toast(msg, problems.length ? "warn" : "good", problems)
}

/** 页面内的轻提示（右下角，几秒后淡出；点击展开详情） */
function toast(text, kind = "good", details = []) {
  let box = document.getElementById("import-toast")
  if (!box) {
    box = el("div", "import-toast")
    box.id = "import-toast"
    document.body.append(box)
  }
  clear(box)
  box.className = `import-toast ${kind}`
  box.append(el("div", "toast-title", text))
  if (details.length) {
    const ul = el("ul", "toast-details")
    for (const d of details.slice(0, 8)) ul.append(el("li", null, d))
    if (details.length > 8) ul.append(el("li", null, `…另有 ${details.length - 8} 条`))
    box.append(ul)
  }
  box.hidden = false
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { box.hidden = true }, details.length ? 12000 : 5000)
}

/** 导入树的横幅：说明它来自本地文件、没有索引期产物（有实战证据时照常显示徽章） */
function renderImportBanner(tree) {
  const box = el("div", "import-banner")
  box.append(el("b", null, "手动导入"))
  box.append(el("span", null, ` · ${tree.appearances?.join(", ") ?? "本地文件"} · ${tree.summary?.planId ?? "无 planId"}`))
  box.append(
    el(
      "span",
      null,
      " · 这棵树不在索引里：没有代际对比与冗余统计"
        + (evidenceOf(tree) ? "；实战证据按 planId 匹配到了索引里的同名计划，照常显示" : "；也没有匹配到实战证据"),
    ),
  )
  return box
}

/** 绑定「导入计划」按钮、文件选择框与页面拖放 */
function initImportUI() {
  const input = document.getElementById("import-file")
  document.getElementById("btn-import")?.addEventListener("click", () => input?.click())
  input?.addEventListener("change", () => {
    void importPlanFiles(input.files).finally(() => { input.value = "" })
  })
  // 拖放：整页接收 JSON（拖到输入框/可编辑区时不拦截）
  const over = el("div", "drop-overlay")
  over.textContent = "松开以导入计划 JSON"
  document.body.append(over)
  let depth = 0
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files")
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return
    depth++
    over.classList.add("is-on")
  })
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "copy"
  })
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return
    depth = Math.max(0, depth - 1)
    if (!depth) over.classList.remove("is-on")
  })
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    depth = 0
    over.classList.remove("is-on")
    const files = [...(e.dataTransfer?.files ?? [])].filter((f) => /\.json$/i.test(f.name))
    if (!files.length) {
      toast("拖入的文件里没有 .json（只接受计划 JSON）", "warn")
      return
    }
    void importPlanFiles(files)
  })
}


/**
 * 实战证据（evidence.json，~1MB，全量拉一次并常驻）。缺文件时静默降级为「无证据」，
 * 所有依赖它的渲染分支都走「不显示」而不是「显示 0」。
 */
async function loadEvidence() {
  if (state.evidence) return state.evidence
  if (!state.evidencePromise) {
    state.evidencePromise = fetchRaw("./evidence.json")
      .then((doc) => (state.evidence = doc?.byPlanId ?? {}))
      .catch(() => (state.evidence = {}))
  }
  return state.evidencePromise
}

/** 当前树的实战证据（按 planId 取；没有就 null） */
function evidenceOf(tree) {
  const id = tree?.summary?.planId
  if (!id || !state.evidence) return null
  return state.evidence[id] ?? null
}

/**
 * L1 批次的对局读数 + 反思产物（batch-readings.json，按 planId 取）。
 *
 * 与 evidence.json 的分工：evidence.json 是**逐规则命中/落空表**（①b 与规则卡徽章），
 * 本文件是 L1 批次新增的两族读数——
 *   ① `runReading`：run 级 summary 读数（seatPairs / perSeat / perRuleThenMissBudget）
 *      + trace 键覆盖（条目录像：budget / diceSpent / scoreBreakdown / threat 后验 / thenMissBudget）；
 *   ② `reflection`：**反思产物区**（`<out>.replay-report.json` 的 resultClaims、
 *      `<out>.reflection.json` 的 ruleVerdicts（含 revise_budget / revise_values 归因键）、
 *      `<out>.strength-gate/<label>/gate/gate-report.json` 的裁决与 `rounds` 差）。
 * 两者都按 **planId** 连接（reflection 用 `basePlanId` = 被修订的那棵树），
 * 连不上就整节不渲染——绝不按目录名硬配。
 */
async function loadBatchReadings() {
  if (state.batchReadings) return state.batchReadings
  if (!state.batchPromise) {
    state.batchPromise = fetchRaw("./batch-readings.json")
      .then((doc) => (state.batchReadings = doc?.byPlanId ?? {}))
      .catch(() => (state.batchReadings = {}))
  }
  return state.batchPromise
}

function batchReadingsOf(tree) {
  const id = tree?.summary?.planId
  if (!id || !state.batchReadings) return null
  return state.batchReadings[id] ?? null
}

/** 该模型的产物版本目录（如 v4.0）——单元标签表的键要用它 */
function versionOf(ds, model) {
  return ds?.models?.find((m) => m.id === model)?.versions?.[0] ?? "v4.0"
}

function treesOf(ds) {
  return ds?.trees ?? []
}

function findTree(ds, sel) {
  return treesOf(ds).find(
    (t) =>
      t.model === sel.model &&
      t.unit === sel.unit &&
      t.layer === sel.layer &&
      (t.label ?? null) === (sel.label ?? null) &&
      t.gen === sel.gen,
  )
}

function findTreeOf(ds, t, { model = t.model, gen = t.gen } = {}) {
  return treesOf(ds).find(
    (x) =>
      x.model === model &&
      x.unit === t.unit &&
      x.layer === t.layer &&
      (x.label ?? null) === (t.label ?? null) &&
      x.gen === gen,
  )
}

function gensOfModel(ds, model) {
  const s = new Set()
  for (const t of treesOf(ds)) if (t.model === model) s.add(t.gen)
  const order = ds?.genOrder ?? []
  return [...s].sort((a, b) => {
    const ra = order.indexOf(a)
    const rb = order.indexOf(b)
    if (ra >= 0 || rb >= 0) return (ra < 0 ? 1e9 : ra) - (rb < 0 ? 1e9 : rb)
    return genNum(a) - genNum(b) || String(a).localeCompare(String(b))
  })
}
const genNum = (g) => Number(String(g).replace(/^r/, "")) || 0

/** 同一 (模型/单元/层/label) 下实际存在的代际（排序）。代下拉与基准解析都用它，避免选出不存在的树 */
function gensOfContext(ds, sel) {
  const s = new Set()
  for (const t of treesOf(ds)) {
    if (t.model !== sel.model || t.unit !== sel.unit || t.layer !== sel.layer) continue
    if ((t.label ?? null) !== (sel.label ?? null)) continue
    s.add(t.gen)
  }
  // 顺序 = 数据集声明的 genOrder（锦标赛 r0..rN / 实验 run 的手臂序）；缺失者退到末尾
  const order = ds?.genOrder ?? []
  return [...s].sort((a, b) => {
    const ra = order.indexOf(a)
    const rb = order.indexOf(b)
    if (ra !== rb) return (ra < 0 ? order.length + genNum(a) : ra) - (rb < 0 ? order.length + genNum(b) : rb)
    return genNum(a) - genNum(b) || String(a).localeCompare(String(b))
  })
}

/**
 * 「从 r1 开始标记变动」的默认基准：rN 的基准 = 同一层级的 r(N-1)。
 * baseMode=auto 时随所选代自动滑动；r0 无上一代 → null（首代无变动可言）。
 */
function resolveBaseGen(ds, sel) {
  const gens = gensOfContext(ds, sel)
  if (!gens.includes(sel.gen)) return null
  if (state.sel.baseMode === "off") return null
  if (state.sel.baseMode === "manual") {
    return sel.base && sel.base !== sel.gen && gens.includes(sel.base) ? sel.base : null
  }
  return prevGenOf(gens, sel.gen)
}

/** 基准树（同一 model/unit/layer/label、基准代；V3 种群子代优先对比实际父代） */
function findBaseTree(ds, t) {
  if (state.sel.baseMode === "off") return null
  if (state.sel.baseMode === "auto" && t?.v3?.diffBaseKey) {
    const parent = treesOf(ds).find((x) => x.key === t.v3.diffBaseKey)
    if (parent) return parent
  }
  const gen = resolveBaseGen(ds, { ...state.sel, model: t.model, unit: t.unit, layer: t.layer, label: t.label, gen: t.gen })
  return gen ? findTreeOf(ds, t, { gen }) : null
}

function unitsOf(ds, model) {
  const s = new Set()
  for (const t of treesOf(ds)) if (t.model === model) s.add(t.unit)
  return [...s].sort((a, b) => Number(a) - Number(b) || String(a).localeCompare(String(b)))
}

/** 层键：`<layer>` 或 `<layer>|<label>`。label 不只是 single 层专有——
 *  实验 run 目录用 label 区分同手臂的多个种子（s1/s2），必须各自成层。 */
function layerKeyOf(t) {
  return t.label ? `${t.layer}|${t.label}` : t.layer
}

function layersOf(ds, model, unit) {
  const set = new Map()
  for (const t of treesOf(ds)) {
    if (t.model !== model || t.unit !== unit) continue
    const k = layerKeyOf(t)
    if (!set.has(k)) set.set(k, { layer: t.layer, label: t.label, key: k, tree: t })
  }
  return [...set.values()].sort((a, b) => (a.layer === b.layer ? String(a.label ?? "").localeCompare(String(b.label ?? "")) : a.layer === "general" ? -1 : 1))
}

/* ── 牌组身份：**属于树，不属于单元** ────────────────────────────────────────
   单元（= plans 布局下的目录）与牌组**不是一对一**。实测 `candidates-ab-v40` 的
   `plans/deepseek-v4.1-flash/` 一个目录里放了 d2/d5/d6 三套牌；早期的单元级标签
   （`unitLabels` / `unitDeckName`）是「最后写入者胜」，于是三套牌全被标成
   莫娜/凝光/芭芭拉，而 d2 那棵树其实是雷鹤。

   现在的取数顺序：树自己的 `ownCharacters` / `deckName` → 树自己的 `ownDeckCode`
   现场解码 → 单元级映射（仅当该单元确实只有一套牌时才存在）→ 只显示单元名。
   ───────────────────────────────────────────────────────────────────────── */

/** 该树自己的三张角色 defId（不解码 manifest 里没有的老索引时回落现场解码） */
function treeChars(tree) {
  if (Array.isArray(tree?.ownCharacters) && tree.ownCharacters.length) return tree.ownCharacters
  if (tree?.ownDeckCode) {
    const d = decodeDeck(tree.ownDeckCode, state.shareId)
    if (d) return d.characters
  }
  return null
}

/** 单元 → 该单元下出现过的**不同牌组**（每个牌组取一棵代表树） */
function unitDecks(ds, model, unit) {
  const seen = new Map()
  for (const t of treesOf(ds)) {
    if (t.model !== model || t.unit !== unit) continue
    const key = t.ownDeckCode ?? t.ownCharacters?.join("-") ?? ""
    if (!seen.has(key)) seen.set(key, t)
  }
  return [...seen.values()]
}

/** 单元级兜底映射（只在单元确实只有一套牌时才被 build 写上） */
function unitChars(ds, model, unit) {
  if (Array.isArray(ds?.unitDeckCount?.[`${model}|${unit}`]) && ds.unitDeckCount[`${model}|${unit}`] > 1) return null
  return ds?.unitLabels?.[`${model}|${versionOf(ds, model)}|${unit}`] ?? null
}

function teamOf(chars) {
  return chars ? chars.map((c) => state.fmt.idName(c)).join("/") : null
}

/** 单棵树的牌组文案：`水早 · 重云/早柚/深渊使徒·激流` */
function treeDeckLabel(tree) {
  const chars = treeChars(tree)
  const team = teamOf(chars)
  const name = tree?.deckName ?? null
  if (name && team) return `${name} · ${team}`
  if (name) return name
  if (team) return team
  return null
}

/**
 * 单元文案。传了 `tree` 就按**那棵树自己的牌组**说，否则按单元说：
 * 单牌组单元给出牌组名，多牌组单元**不许瞎标一套**，直接说「N 种牌组」并列出前两套。
 * 非纯数字的单元名一律回缀到结尾（锦标赛的单元是 `0/1/2…`，保持原样不被噪声污染）。
 */
function unitLabelOf(ds, model, unit, tree = null) {
  const suffix = /^\d+$/.test(String(unit ?? "")) ? "" : ` ［${unit}］`
  if (tree) return `${treeDeckLabel(tree) ?? `卡组 ${unit}`}${suffix}`

  const decks = unitDecks(ds, model, unit)
  if (decks.length === 1) return `${treeDeckLabel(decks[0]) ?? `卡组 ${unit}`}${suffix}`
  if (decks.length > 1) {
    const heads = decks.slice(0, 2).map((t) => (treeChars(t) ?? [])[0]).filter((x) => x != null).map((c) => state.fmt.idName(c))
    const more = decks.length > 2 ? " …" : ""
    return `${unit} · ${decks.length} 种牌组${heads.length ? `（${heads.join(" / ")}${more}）` : ""}`
  }
  // 没有自己牌组信息的树（旧索引）：退回单元级映射
  const fallback = teamOf(unitChars(ds, model, unit))
  return `${fallback ? `卡组 ${fallback}` : `卡组 ${unit}`}${suffix}`
}

function layerLabel(layer, label, tree = null) {
  // 实验 run 目录会自带层标签（如「种子 s1」），优先用它
  if (tree?.layerLabel) return tree.layerLabel
  // label 不只为 Single 专有：plans 布局用它区分同单元的多个产物
  // （种子 `d0-mirror.s1`、形态 `v1.seed99500010`…），必须回缀，否则下拉里多行同文
  const suffix = label ? ` · ${label}` : ""
  return layer === "general" ? `General 通用层${suffix}` : `Single 对局层 · 对手牌组${label ? ` ${label}` : " —"}`
}

/** 代选项文案：rN → 「rN（第 N 代）」；手臂名（实验 run）→ 原样 + 手臂提示 */
function genOptionLabel(gen) {
  return /^r\d+$/.test(String(gen)) ? `${gen}（第 ${genNum(gen)} 代）` : `${gen}（手臂）`
}

/* ────────────────────────── 渲染：树 ────────────────────────── */

function badge(text, cls = "") {
  const b = el("span", `badge ${cls}`.trim())
  b.textContent = text
  return b
}

function kvBadge(k, v) {
  const b = el("span", "badge")
  b.append(document.createTextNode(`${k} `))
  const bb = el("b", null, String(v))
  b.append(bb)
  return b
}

/**
 * 卡牌匹配规格（mulligan 的 keep/toss、selectCard 的 choose 同形：cardDefId 优先于 cardTag）
 * → chip。`fallback` = 两者都缺时的文案（selectCard 的 choose 必填其一，mulligan 可缺）。
 */
function cardSpecChip(fmt, spec, fallback = "（未指定）") {
  if (!spec || (spec.cardDefId == null && spec.cardTag == null)) return el("span", "muted", fallback)
  if (spec.cardDefId != null) return el("span", "chip cat-hand", `「${fmt.idName(spec.cardDefId)}」`)
  return el("span", "chip cat-hand", `${TAG_CN[spec.cardTag] ?? spec.cardTag} 类牌`)
}

/** selectCard 的 choose → chip（cardDefId 精确优先，缺则 tag） */
function chooseChip(fmt, choose) {
  const chip = cardSpecChip(fmt, choose, "（未指定候选）")
  if (choose?.cardDefId != null && choose?.cardTag != null) {
    chip.title = `cardDefId 命中则选它，否则退回 tag=${choose.cardTag}`
    chip.append(el("span", "muted", `（否则 ${TAG_CN[choose.cardTag] ?? choose.cardTag} 类）`))
  }
  return chip
}

/** 渲染单条 reroll 规则内容（兼容传统 keepElements 与 V4 buckets / keepOmni / intentIds） */
function appendRerollSpecChips(fmt, row, r, { clickableIntent = false } = {}) {
  if (Array.isArray(r?.intentIds) && r.intentIds.length) {
    for (const iid of r.intentIds) {
      const chip = el("code", "intent-id v4-intent-scope", iid)
      chip.title = `仅活跃意图为「${iid}」时生效（V4 reroll.intentIds）`
      if (clickableIntent) {
        chip.addEventListener("click", () => document.getElementById(`intent-${iid}`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
      }
      row.append(chip)
    }
  }
  const buckets = sortedRerollBuckets(r?.buckets)
  if (buckets.length) {
    for (const b of buckets) {
      const chip = el("span", "chip cat-dice v4-bucket-chip")
      if (b.kind === "element") {
        const svg = ELEMENT_DICE_SVG[b.element]
        if (svg) {
          const ic = svgIcon(svg, { size: "sm", title: `${ELEMENT_CN[b.element] ?? b.element}骰` })
          if (ic) chip.append(ic)
        }
        chip.append(document.createTextNode(`${ELEMENT_CN[b.element] ?? b.element ?? "?"} ×${b.count ?? "?"}${b.priority != null && b.priority !== 0 ? ` p${b.priority}` : ""}`))
        chip.title = "V4 固定元素锁骰桶（恒先于 anySame 桶；数值小者先处理）"
      } else {
        const ic = svgIcon("DiceSame", { size: "sm", title: "同色数量桶" })
        if (ic) chip.append(ic)
        chip.append(document.createTextNode(`同色最多 ×${b.count ?? "?"}${b.priority != null && b.priority !== 0 ? ` p${b.priority}` : ""}`))
        chip.title = "V4 同色数量桶（anySame：在剩余未锁骰子里锁数量最多的一种颜色）"
      }
      row.append(chip)
    }
    if (r?.keepOmni === false) {
      const ko = el("span", "chip cat-threat", "多余万能重投")
      ko.title = "keepOmni: false — 未被任何桶占用的万能骰交回重投池"
      row.append(ko)
    } else {
      const ko = el("span", "chip cat-process", "保留多余万能")
      ko.title = "keepOmni 缺省 true — 未被任何桶占用的万能骰仍然保留"
      row.append(ko)
    }
    if (r?.minKeep != null) row.append(el("span", "chip cat-dice", `兜底至少留 ${r.minKeep}`))
  } else {
    row.append(
      el("span", "chip cat-dice", `保留 ${(r?.keepElements ?? []).map((e) => ELEMENT_CN[e] ?? e).join("/")}${r?.minKeep != null ? ` ≥${r.minKeep}` : ""}`),
    )
  }
}

/**
 * 开局条目（chooseActive / mulligan / reroll）、selectCard 与 onDefeatChooseActive 的变更摘要行。
 * 这些节**没有 then**——早前变更面板错误地复用了规则渲染器，于是把
 * `keep`/`toss`/`keepElements` 当成缺失的动作，渲染出 "unknown unknown"。
 */
function renderOpeningSummary(fmt, section, entry, badge = null) {
  const row = el("div", "opening-row change-row")
  if (badge) {
    const [text, cls] = CHANGE_LABEL[badge] ?? [badge, "chg"]
    row.append(el("span", `rbadge ${cls}`, text))
  }
  if (section === "chooseActive") {
    const whens = Array.isArray(entry?.when) ? entry.when : []
    if (!whens.length) row.append(el("span", "chip cat-process", "恒真"))
    else for (const c of whens) row.append(chipFor(fmt, c))
    row.append(el("span", "act switchActive", `出战 ${fmt.idName(entry?.characterDefId)}`))
  } else if (section === "onDefeatChooseActive") {
    const whens = Array.isArray(entry?.when) ? entry.when : []
    if (!whens.length) row.append(el("span", "chip cat-process", "恒真"))
    else for (const c of whens) row.append(chipFor(fmt, c))
    row.append(el("span", "act switchActive", `阵亡补位 ${fmt.idName(entry?.targetDefId)}`))
  } else if (section === "mulligan") {
    // P2-8：when 是可选闸，先画闸再画 keep/toss（旧版整段忽略 when）
    const whens = Array.isArray(entry?.when) ? entry.when : []
    if (whens.length) {
      row.append(el("span", "kw", "IF"))
      for (const c of whens) row.append(chipFor(fmt, c))
    }
    for (const [key, cls, label] of [["keep", "keep", "保留"], ["toss", "toss", "换掉"]]) {
      const spec = entry?.[key]
      if (!spec) continue
      row.append(el("span", cls, label))
      row.append(el("span", "chip cat-hand", spec.cardDefId != null ? `「${fmt.idName(spec.cardDefId)}」` : `tag=${TAG_CN[spec.cardTag] ?? spec.cardTag}`))
    }
    if (!entry?.keep && !entry?.toss) row.append(el("span", "muted", "（无 keep/toss）"))
  } else if (section === "selectCard") {
    const whens = Array.isArray(entry?.when) ? entry.when : []
    if (!whens.length) row.append(el("span", "chip cat-process", "恒真"))
    else for (const c of whens) row.append(chipFor(fmt, c))
    row.append(chooseChip(fmt, entry?.choose))
  } else if (section === "reroll") {
    const whens = Array.isArray(entry?.when) ? entry.when : []
    if (!whens.length) row.append(el("span", "chip cat-process", "恒真"))
    else for (const c of whens) row.append(chipFor(fmt, c))
    appendRerollSpecChips(fmt, row, entry)
  }
  if (entry?.reason) row.append(el("span", "reason reason-inline", entry.reason))
  return row
}

/** F1 旗标副作用 → chip 行（设置本局 / 本回合旗标） */
function flagLine(rule) {
  const sets = Array.isArray(rule?.sets) ? rule.sets : []
  const turns = Array.isArray(rule?.setsTurn) ? rule.setsTurn : []
  if (!sets.length && !turns.length) return null
  const line = el("div", "rule-line flag-line")
  line.append(el("span", "kw", "SETS"))
  for (const n of sets) {
    const c = el("span", "chip flag-chip", `本局旗标 ${n}`)
    c.title = `该规则被选中时写入 PlanPlayerIO 的 gameFlags「${n}」，跨回合持久；读取用 when 的 plan.flag.${n}`
    line.append(c)
  }
  for (const n of turns) {
    const c = el("span", "chip flag-chip turn", `本回合旗标 ${n}`)
    c.title = `写入 turnFlags「${n}」，回合切换时清零；读取用 when 的 plan.turnFlag.${n}`
    line.append(c)
  }
  return line
}

/** 单个原子条件 → chip（带元素骰 / 卡面缩略图） */
function atomChip(c) {
  const node = el("span", `chip cat-${c.cat}${c.dyn ? " dyn" : ""}`)
  const elem = diceElementOf(c.field)
  if (elem) node.append(svgIcon(ELEMENT_DICE_SVG[elem], { title: `${ELEMENT_CN[elem] ?? elem}骰` }) ?? document.createTextNode(""))
  else if (c.id != null) node.append(cardIcon(c.id, { title: `${c.id}` }) ?? document.createTextNode(""))
  node.appendChild(document.createTextNode(c.label))
  node.appendChild(el("span", "op", ` ${c.op} `))
  node.appendChild(el("span", "val", c.val.text))
  node.title = [c.raw, c.source].filter(Boolean).join("\n")
  return node
}

/** THEN 的动作节点：动作种类图标 + （可指名时）卡面缩略图 */
function actionNode(a) {
  const node = el("span", `act ${a.kind}`, `${a.label} ${a.parts.join(" ")}`.trim())
  const ico = svgIcon(a.icon, { title: a.label })
  if (ico) node.prepend(ico)
  const pic = cardIcon(a.iconId, { size: "md", title: a.iconId != null ? `${a.iconId}` : null })
  if (pic) node.prepend(pic)
  return node
}

/** 条件（原子 / anyOf 组）→ chip；组用「任一(a 或 b 或 c)」的括号样式 */
function chipFor(fmt, cond) {
  const c = fmt.condition(cond)
  if (!c.anyOf) return atomChip(c)
  const group = el("span", `chip chip-anyof${c.dyn ? " dyn" : ""}`)
  group.append(el("span", "anyof-kw", "任一"))
  group.append(el("span", "anyof-open", "("))
  c.anyOf.forEach((m, i) => {
    if (i) group.append(el("span", "anyof-or", "或"))
    group.append(atomChip(m))
  })
  group.append(el("span", "anyof-open", ")"))
  group.title = c.raw
  return group
}

function sec(title, hint, openDefault = true) {
  const s = el("section", `section${openDefault ? "" : " collapsed"}`)
  const head = el("div", "section-head")
  const caret = el("span", "caret", "▾")
  head.append(caret, el("span", null, title))
  if (hint) head.append(el("span", "hint", hint))
  const body = el("div", "section-body")
  head.addEventListener("click", () => s.classList.toggle("collapsed"))
  s.append(head, body)
  s.__body = body
  return s
}

/* ── 变更渲染（代际变动标记的公共积木） ───────────────────────────────── */

const CHANGE_LABEL = {
  added: ["＋新增", "add"],
  removed: ["−删除", "del"],
  modified: ["~ 修改", "mod"],
  priority: ["≠ 优先级", "chg"],
  reason: ["✎ 理由", "rsn"],
}

const CHANGE_TITLE = {
  added: "上一代没有这条规则",
  removed: "本代删掉了这条规则",
  modified: "同一条规则被改写：条件做集合差、动作看 then 字段",
  priority: "条件与动作逐字相同，只有 priority 变了（求值次序变化）",
  reason: "条件与动作逐字相同，只有理由文字变了",
}

/** 变动计数行：＋新增 / ~修改 / −删除 / ✎仅理由 / ≠仅 priority / =未变 */
function changeCountsRow(counts, { compact = false } = {}) {
  const row = el("div", "change-counts")
  const item = (cls, label, n, hint) => {
    const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
    b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
    b.title = hint
    return b
  }
  row.append(item("add", compact ? "增" : "新增", counts.added, CHANGE_TITLE.added))
  row.append(item("mod", compact ? "改" : "修改", counts.modified, CHANGE_TITLE.modified))
  row.append(item("del", compact ? "删" : "删除", counts.removed, CHANGE_TITLE.removed))
  row.append(item("rsn", compact ? "理由" : "仅理由", counts.reason, CHANGE_TITLE.reason))
  row.append(item("chg", compact ? "序" : "仅 priority", counts.priority, CHANGE_TITLE.priority))
  const same = el("span", "ccount same")
  same.append(el("b", null, String(counts.same)), document.createTextNode(" 未变"))
  same.title = "未变动的规则条数（全局链 + 各阶段合计，故可大于「全局规则链」的条数）"
  row.append(same)
  if (counts.changed === 0) row.append(el("span", "ccount nochange", "本代无变动"))
  return row
}

/** 单条规则的 WHEN/THEN 摘要（变更清单复用；baseRule 给出时标出条件增删与动作变化） */
function renderRuleSummary(fmt, rule, badge = null, baseRule = null) {
  const row = el("div", "opening-row change-row")
  if (badge) {
    const [text, cls] = CHANGE_LABEL[badge] ?? [badge, "chg"]
    const b = el("span", `rbadge ${cls}`, text)
    if (CHANGE_TITLE[badge]) b.title = CHANGE_TITLE[badge]
    row.append(b)
  }
  const whens = Array.isArray(rule?.when) ? rule.when : []
  if (whens.length === 0) row.append(el("span", "chip cat-process", "恒真"))
  else {
    const delta = baseRule ? ruleDelta(baseRule, rule) : null
    const addedKeys = new Set((delta?.condAdded ?? []).map(conditionKey))
    for (const c of whens) {
      const node = chipFor(fmt, c)
      if (addedKeys.has(conditionKey(c))) node.classList.add("cond-new")
      row.append(node)
    }
    for (const c of delta?.condRemoved ?? []) {
      const node = chipFor(fmt, c)
      node.classList.add("cond-gone")
      node.title = `${node.title}（本代已删除）`
      row.append(node)
    }
  }
  const a = fmt.action(rule?.then)
  const act = actionNode(a)
  if (baseRule && thenKey(baseRule) !== thenKey(rule)) act.classList.add("act-changed")
  row.append(act)
  if (a.target) row.append(el("span", "mod", a.target))
  for (const m of a.mods) row.append(el("span", "mod", m))
  const flags = flagLine(rule)
  if (flags) row.append(flags)
  if (rule?.reason) row.append(el("span", "reason reason-inline", rule.reason))
  return row
}

/** 该改写明细是否有任何可展示内容 */
function deltaHasChanges(d) {
  return Boolean(
    d &&
      (d.priorityChanged ||
        d.thenFields.length ||
        d.reasonChanged ||
        d.setsAdded.length ||
        d.setsRemoved.length ||
        d.setsTurnAdded.length ||
        d.setsTurnRemoved.length),
  )
}

/** 改写明细：priority 旧→新 / then 字段旧→新 / 旗标增删 / 旧理由 */
function renderRuleDeltaLine(fmt, delta) {
  const box = el("div", "delta-line")
  if (delta.priorityChanged) box.append(el("span", "delta-item", `priority ${delta.priorityFrom} → ${delta.priorityTo}`))
  for (const f of delta.thenFields) {
    // L1-3/L1-5 K1b：scoreWeights 用同一套人话渲染（旧→新各一次），不要甩两坨 JSON
    if (f.key === "scoreWeights") {
      box.append(el("span", "delta-item warn", `then.scoreWeights: ${scoreWeightsTextOf(f.from) ?? "（无）"} → ${scoreWeightsTextOf(f.to) ?? "（无）"}`))
      continue
    }
    const from = f.from === undefined ? "（无）" : JSON.stringify(f.from)
    const to = f.to === undefined ? "（无）" : JSON.stringify(f.to)
    box.append(el("span", "delta-item warn", `then.${f.key}: ${from} → ${to}`))
  }
  for (const [added, removed, label] of [
    [delta.setsAdded, delta.setsRemoved, "本局旗标"],
    [delta.setsTurnAdded, delta.setsTurnRemoved, "本回合旗标"],
  ]) {
    for (const n of added) box.append(el("span", "delta-item flag", `${label} +${n}`))
    for (const n of removed) box.append(el("span", "delta-item flag-off", `${label} −${n}`))
  }
  if (delta.reasonChanged) {
    const r = el("span", "delta-item rsn")
    r.append(el("b", null, "理由旧："))
    r.append(el("span", "reason-old", delta.reasonFrom || "（空）"))
    box.append(r)
    if (delta.reasonTo) box.append(el("span", "delta-item rsn", `理由新：${delta.reasonTo}`))
  }
  return box
}

/** 一组规则（全局链 / 某阶段）的变更清单：新增 / 修改 / 删除 */
function renderChangeGroups(fmt, group) {
  const box = el("div", "change-group")
  const { match, baseRules, curRules, counts } = group
  if (!match) {
    box.append(el("div", "change-head", `${group.label} · ${group.status === "added" ? "整段新增" : "整段删除"}`))
    for (const r of group.status === "added" ? curRules : baseRules) {
      box.append(renderRuleSummary(fmt, r, group.status === "added" ? "added" : "removed"))
    }
    return box
  }
  if (counts.changed === 0 && !group.gateChanged) {
    box.append(el("div", "muted", `${group.label}：无变动`))
    return box
  }

  if (group.gateChanged) {
    const g = el("div", "opening-row change-row")
    g.append(el("span", "rbadge mod", "~ 阶段闸"))
    g.append(el("span", "kw", "旧"))
    for (const c of group.baseWhen ?? []) g.append(chipFor(fmt, c))
    if (!(group.baseWhen ?? []).length) g.append(el("span", "chip cat-process", "恒真"))
    g.append(el("span", "kw", "新"))
    for (const c of group.curWhen ?? []) g.append(chipFor(fmt, c))
    if (!(group.curWhen ?? []).length) g.append(el("span", "chip cat-process", "恒真"))
    box.append(g)
  }

  const mods = [...match.byIndex.entries()].filter(([, d]) => d.status === "modified")
  const touched = [...match.byIndex.entries()].filter(([, d]) => d.status === "priority" || d.status === "reason")
  if (match.added.length) {
    box.append(el("div", "change-head", `＋ 新增 ${match.added.length} 条`))
    for (const j of match.added) box.append(renderRuleSummary(fmt, curRules[j], "added"))
  }
  if (mods.length || touched.length) {
    box.append(el("div", "change-head", `~ 修改 ${mods.length + touched.length} 条`))
    for (const [j, d] of mods) {
      const baseRule = baseRules[d.baseIndex]
      box.append(renderRuleSummary(fmt, curRules[j], "modified", baseRule))
      box.append(renderRuleDeltaLine(fmt, ruleDelta(baseRule, curRules[j])))
    }
    for (const [j, d] of touched) {
      const baseRule = baseRules[d.baseIndex]
      box.append(renderRuleSummary(fmt, curRules[j], d.status, baseRule))
      box.append(renderRuleDeltaLine(fmt, ruleDelta(baseRule, curRules[j])))
    }
  }
  if (match.removed.length) {
    box.append(el("div", "change-head", `− 删除 ${match.removed.length} 条`))
    for (const i of match.removed) box.append(renderRuleSummary(fmt, baseRules[i], "removed"))
  }
  return box
}

/** ⓪ 本代变更面板：计数 + 只看变动开关 + 开局变动 + 逐组变更清单 */
/**
 * ④b 计划旗标链（F1）：读写配对 + 三类死链告警。只在本树范围判定
 * （portfolio 另一层可能设置同名旗标，故跨层同名不算死链）。
 */
function flagSite(site) {
  return `${site.where}${site.priority == null ? "" : ` #${site.priority}`}`
}

function flagAction(fmt, site) {
  const a = fmt.action(site.then)
  return [...new Set([a.label, ...a.parts, a.target].filter(Boolean))].join(" ")
}

// 每个对比栏独立解析，同名旗标在不同计划或作用域中不一定代表同一动作。
export function withFlagSources(fmt, chains) {
  const sources = new Map()
  for (const c of chains) {
    for (const [scope, prefix, duration] of [["game", "flag", "本局"], ["turn", "turnFlag", "本回合"]]) {
      const writers = c.writes.filter(w => w.scope === scope)
      const actions = [...new Set(writers.map(w => flagAction(fmt, w)))]
      const details = writers.map(w => `${flagSite(w)} → ${flagAction(fmt, w)}`)
      sources.set(`plan.${prefix}.${c.name}`, {
        label: `${duration}是否选过「${c.name}」标记的规则（${actions.length ? actions.join(" / ") : "本树未找到同作用域写入规则"}）`,
        source: details.join("\n"),
      })
    }
  }
  const condition = (cond) => {
    const c = fmt.condition(cond)
    if (c.anyOf) return { ...c, anyOf: cond.anyOf.map(condition) }
    return sources.has(c.field) ? { ...c, ...sources.get(c.field) } : c
  }
  return { ...fmt, condition }
}

function renderFlagChains(chains, fmt) {
  const bad = chains.filter((c) => c.danglingWrite || c.danglingRead || c.scopeMismatch)
  const section = sec(
    "④b 计划旗标链（F1）",
    `${chains.length} 个旗标 · 写侧 sets/setsTurn ↔ 读侧 plan.flag.* / plan.turnFlag.*${bad.length ? ` · ${bad.length} 个可疑` : ""}`,
    bad.length > 0,
  )
  const body = section.__body
  const summary = el("div", "change-counts")
  const mk = (cls, n, label, hint) => {
    const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
    b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
    b.title = hint
    return b
  }
  summary.append(
    mk("add", chains.length - bad.length, "链完整", "读写都有人"),
    mk("mod", chains.filter((c) => c.danglingWrite).length, "写了没人读", "写侧死链尾——本树内该旗标设置后没有任何条件读取它"),
    mk("del", chains.filter((c) => c.danglingRead).length, "本树只读", "本树内无同作用域写入规则；未写入时该旗标值为 false（== false 恒成立），组合计划中也可能由另一层写入"),
    mk("rsn", chains.filter((c) => c.scopeMismatch).length, "作用域不匹配", "同名旗标一处写 game 作用域、一处读 turn 作用域"),
  )
  body.append(summary)
  body.append(
    el(
      "div",
      "muted flag-note",
      "只检查本树；组合计划的另一层也可能读写同名旗标。选中带标记的规则或备选动作才写入，其他规则选择相同动作不算。本回合旗标在换回合时清零。",
    ),
  )

  for (const c of chains) {
    const box = el("div", "subblock flag-chain")
    const head = el("h4")
    const name = el("code", "flag-name", c.name)
    head.append(name)
    if (c.scopeMismatch) head.append(el("span", "rbadge mod", "作用域不匹配"))
    else if (c.danglingWrite) head.append(el("span", "rbadge chg", "本树只写"))
    else if (c.danglingRead) head.append(el("span", "rbadge del", "本树只读"))
    else head.append(el("span", "rbadge add", "本树有读写"))
    box.append(head)
    const wline = el("div", "opening-row change-row")
    wline.append(el("span", "kw", "写"))
    if (!c.writes.length) wline.append(el("span", "muted", "（本树无人设置）"))
    for (const w of c.writes) wline.append(el("span", "chip flag-chip", `${w.scope === "game" ? "本局" : "本回合"} · ${flagSite(w)} → ${flagAction(fmt, w)}`))
    box.append(wline)
    const rline = el("div", "opening-row change-row")
    rline.append(el("span", "kw", "读"))
    if (!c.reads.length) rline.append(el("span", "muted", "（本树无人读取）"))
    for (const rd of c.reads) rline.append(el("span", "chip flag-chip turn", `${rd.scope === "game" ? "本局" : "本回合"} · ${flagSite(rd)}`))
    box.append(rline)
    body.append(box)
  }
  return section
}

/* ────────── ④c 顶层决策面段：values（价值表）/ budget（骰预算）/ scoreWeights ──────────
   L1-3 / L1-5 K1b（values + 加权 tie-break）与 L1-9（budget）三段合看：
   `values` 说"这个动作值多少"、`budget` 说"这一回合总共能花几枚骰子"、
   `then.scoreWeights` 说"同一规则的多候选按什么加权择优"——
   **配额 + 每骰价值 + 择优口径 = 真正的分配**。

   三段都是**顶层/规则级增量可选键**：老产物（无之）⇒ 整节不渲染（`renderPlanSections`
   返回 null），不占位、不报 0。values 段自带一条纪律：它**本身不参与打分**，
   只有规则显式声明 `declared_value` 权重时才进加权和——面板上必须写清，否则会被读成
   "写了就一定生效"。 */

/** 收集本树所有声明了 `then.scoreWeights` 的规则（全局链 / 各阶段 / 意图局部链） */
function scoreWeightRulesOf(plan) {
  const out = []
  const push = (rules, where) => {
    for (const r of rules ?? []) if (r?.then?.scoreWeights != null) out.push({ rule: r, where })
  }
  push(plan?.rules, "全局链")
  for (const ph of plan?.phases ?? []) push(ph.rules, `阶段 ${ph.phaseId}`)
  for (const it of plan?.intents ?? []) push(it.rules, `意图 ${it.id}`)
  return out
}

function renderPlanSections(fmt, plan) {
  const values = plan?.values && typeof plan.values === "object" ? Object.entries(plan.values) : []
  const perTurn = Array.isArray(plan?.budget?.perTurn) ? plan.budget.perTurn : []
  const swRules = scoreWeightRulesOf(plan)
  if (!values.length && !perTurn.length && !swRules.length) return null

  const section = sec(
    "④c 价值表与骰预算（values / budget / scoreWeights）",
    [
      values.length ? `价值表 ${values.length} 条` : null,
      perTurn.length ? `骰配额 ${perTurn.length} 条` : null,
      swRules.length ? `加权 tie-break ${swRules.length} 条规则` : null,
    ].filter(Boolean).join(" · "),
    values.length + perTurn.length > 0,
  )
  section.dataset.section = "plansections"
  const body = section.__body

  if (values.length) {
    const box = el("div", "subblock plan-values")
    box.append(el("h4", null, "声明式价值表（values）", el("span", "tag", `${values.length} 条`)))
    box.append(
      el(
        "div",
        "muted plan-note",
        "键语法 = defId:<id> / tag:<tag>；同键命中同一动作时求和。该表**本身不参与打分**——只有规则的 then.scoreWeights.feature 显式声明 {\"name\":\"declared_value\",\"weight\":…} 时才进加权和（隐式权重 0）。",
      ),
    )
    for (const [k, v] of values) {
      const row = el("div", "opening-row change-row sw-line")
      row.append(el("code", "refchip", String(k)))
      row.append(el("span", "chip cat-dice", valuesKeyLabel(fmt, k)))
      row.append(el("span", "chip cat-process", valueSpecText(v)))
      const per = el("span", "chip", `每骰 ${v?.perDie ?? 0}`)
      per.title = "该项贡献 = value + perDie × requiredCost 计数和（通常取负值给「贵牌降权」）"
      row.append(per)
      box.append(row)
    }
    body.append(box)
  } else if (plan?.values && typeof plan.values === "object") {
    const box = el("div", "subblock plan-values")
    box.append(el("h4", null, "声明式价值表（values）", el("span", "tag", "空表")) )
    box.append(el("div", "muted plan-note", "顶层 values 存在但没有任何条目（空表）：与缺省逐字节等价，不产生任何打分项。"))
    body.append(box)
  }

  if (perTurn.length) {
    const box = el("div", "subblock plan-budget")
    box.append(el("h4", null, "声明式骰预算（budget.perTurn）", el("span", "tag", `${perTurn.length} 条配额`)))
    box.append(
      el(
        "div",
        "muted plan-note",
        "数组序求值、**首条 when 全真者生效**（无 priority）；本回合该侧净支付骰数达到 diceMax 时，耗骰候选被硬滤除，只余零净支出动作（declareEnd / 调和）。净支出口径 = self.diceSpentThisTurn（调和记 0）。",
      ),
    )
    perTurn.forEach((e, i) => box.append(renderBudgetEntry(fmt, { key: `#${i}`, spec: e })))
    body.append(box)
  }

  if (swRules.length) {
    const box = el("div", "subblock plan-scoreweights")
    box.append(el("h4", null, "加权 tie-break（then.scoreWeights）", el("span", "tag", `${swRules.length} 条规则`)))
    box.append(
      el(
        "div",
        "muted plan-note",
        "同一规则多候选的择优口径：score = Σ 权重 × 特征值。缺省（不写本键）走旧路径逐字节不变；写了就按这里的权重覆盖隐式值（同名 feature 覆盖隐式权重，未提及的特征权重 0）。",
      ),
    )
    for (const { rule, where } of swRules) {
      const row = el("div", "opening-row change-row sw-line")
      row.append(el("span", "chip layer-tag", where))
      row.append(el("code", "refchip", `priority ${rule.priority}`))
      row.append(el("span", "chip cat-dice", scoreWeightsTextOf(rule.then.scoreWeights)))
      body.append(row)
    }
    body.append(box)
  }

  return section
}

/** ④d 全局手牌策略（V4 HandPolicyV1）：保护不弃 / 优先调和弃置 / 最晚出牌回合 */
function renderHandPolicySection(fmt, plan) {
  const n = normalizeHandPolicy(plan?.handPolicy)
  if (!n) return null
  const total = n.protect.length + n.preferDiscard.length + n.latePlayMaxRound.length
  const section = sec(
    "④d 全局手牌策略（handPolicy）",
    [
      n.protect.length ? `保护 ${n.protect.length}` : null,
      n.preferDiscard.length ? `优先弃 ${n.preferDiscard.length}` : null,
      n.latePlayMaxRound.length ? `最晚回合 ${n.latePlayMaxRound.length}` : null,
    ].filter(Boolean).join(" · ") || `${total} 项`,
    true,
  )
  section.dataset.section = "handpolicy"
  section.dataset.planSection = "handPolicy"
  const body = section.__body
  body.append(
    el(
      "div",
      "muted plan-note",
      "V4 声明式手牌纪律：调和（elementalTuning）选弃牌与晚回合出牌约束；若意图节点自身也声明了 handPolicy，两者合并生效。",
    ),
  )
  for (const grp of ["protect", "preferDiscard", "latePlayMaxRound"]) {
    const items = n[grp]
    if (!items.length) continue
    const box = el("div", "subblock v4-hp-group")
    box.append(el("h4", null, HAND_POLICY_GROUP_CN[grp] ?? grp, el("span", "tag", `${items.length} 项`)))
    const list = el("div", "v4-hp-list")
    for (const spec of items) list.append(renderHandPolicyEntryRow(fmt, grp, spec))
    box.append(list)
    body.append(box)
  }
  return section
}

/** ④e 公开状态局部前瞻（V4 LocalSearchV1） */
function renderLocalSearchSection(fmt, plan) {
  const ls = plan?.localSearch
  if (!ls || typeof ls !== "object") return null
  const triggersText = Array.isArray(ls.triggers) && ls.triggers.length
    ? ls.triggers.map((t) => LOCAL_SEARCH_TRIGGER_CN[t] ?? t).join(" · ")
    : "未声明触发口"
  const hint = `${ls.enabled ? "已启用" : "已禁用"} · ${triggersText} · D${ls.maxDepth ?? "?"}/B${ls.beamWidth ?? "?"}/N${ls.maxNodes ?? "?"}`
  const section = sec("④e 公开状态局部前瞻（localSearch）", hint, Boolean(ls.enabled))
  section.dataset.section = "localsearch"
  section.dataset.planSection = "localSearch"
  const body = section.__body
  body.append(
    el(
      "div",
      "muted plan-note",
      "LocalSearchV1 零全知公开状态局部前瞻（仅 action RPC）：仅使用公开可见信息 clone 推演，不偷看对手手牌或牌堆顺序。",
    ),
  )

  const headRow = el("div", "opening-row")
  headRow.append(
    badge(ls.enabled ? "已启用" : "已禁用", ls.enabled ? "good" : "warn"),
    el("span", "chip cat-process", `触发口：${triggersText}`),
  )
  if (ls.includeOpponentReply != null) {
    headRow.append(el("span", "chip cat-opponent", ls.includeOpponentReply ? "含 1 步对手粗略回应" : "不含对手回应"))
  }
  body.append(headRow)

  if (Array.isArray(ls.when) && ls.when.length) {
    const wRow = el("div", "opening-row")
    wRow.append(el("span", "kw", "WHEN"))
    for (const c of ls.when) wRow.append(chipFor(fmt, c))
    body.append(wRow)
  }

  const budgetKeys = ["maxDepth", "beamWidth", "maxNodes", "maxSearchesPerGame", "fastChainLimit", "overrideMargin", "candidateKinds"]
  const hasParams = budgetKeys.some((k) => ls[k] !== undefined)
  if (hasParams) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "搜索预算与阈值"))
    const grid = el("div", "v4-ls-grid")
    for (const k of budgetKeys) {
      if (ls[k] === undefined) continue
      const kv = el("div", "v4-ls-kv")
      kv.append(
        el("span", "v4-ls-k", localSearchKeyLabel(k)),
        el("span", "v4-ls-v", formatLocalSearchVal(fmt, k, ls[k])),
      )
      grid.append(kv)
    }
    box.append(grid)
    body.append(box)
  }

  if (ls.pruning && typeof ls.pruning === "object" && Object.keys(ls.pruning).length) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "剪枝策略（pruning）"))
    const row = el("div", "opening-row")
    for (const k of Object.keys(ls.pruning).sort()) {
      if (ls.pruning[k] === undefined) continue
      const on = Boolean(ls.pruning[k])
      row.append(el("span", `chip ${on ? "cat-process" : ""}`.trim(), `${LOCAL_SEARCH_PRUNING_CN[k] ?? k}：${formatLocalSearchVal(fmt, `pruning.${k}`, ls.pruning[k])}`))
    }
    box.append(row)
    body.append(box)
  }

  if (ls.leafWeights && typeof ls.leafWeights === "object" && Object.keys(ls.leafWeights).length) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "叶子评估权重（leafWeights）"))
    const grid = el("div", "v4-ls-grid")
    for (const k of Object.keys(ls.leafWeights).sort()) {
      if (ls.leafWeights[k] === undefined) continue
      const kv = el("div", "v4-ls-kv")
      kv.append(
        el("span", "v4-ls-k", LOCAL_SEARCH_WEIGHT_CN[k] ?? k),
        el("span", "v4-ls-v", formatLocalSearchVal(fmt, `leafWeights.${k}`, ls.leafWeights[k])),
      )
      grid.append(kv)
    }
    box.append(grid)
    body.append(box)
  }

  if (ls.reason || ls.notes) {
    body.append(el("div", "reason", ls.reason ?? ls.notes))
  }
  return section
}

/** ④f 角色职责声明（PlanRolesV1） */
function renderRolesSection(fmt, plan) {
  const roles = plan?.roles
  if (!roles || typeof roles !== "object") return null
  const carry = Array.isArray(roles.carry) ? roles.carry : []
  const eq = Array.isArray(roles.equipment) ? roles.equipment : []
  const sw = Array.isArray(roles.switchTriggers) ? roles.switchTriggers : []
  const sc = Array.isArray(roles.skillChain) ? roles.skillChain : []
  if (roles.opening == null && !carry.length && !eq.length && !sw.length && !sc.length) return null

  const hint = [
    roles.opening != null ? `首发 ${fmt.idName(roles.opening)}` : null,
    carry.length ? `主C ${carry.length}` : null,
    eq.length ? `装备 ${eq.length}` : null,
    sw.length ? `换人触发 ${sw.length}` : null,
    sc.length ? `技能链 ${sc.length} 步` : null,
  ].filter(Boolean).join(" · ")
  const section = sec("④f 角色职责声明（roles）", hint, false)
  section.dataset.section = "roles"
  const body = section.__body

  if (roles.opening != null || carry.length) {
    const row = el("div", "opening-row")
    if (roles.opening != null) row.append(el("span", "chip cat-self", `首发位：${fmt.idName(roles.opening)}`))
    if (carry.length) row.append(el("span", "chip cat-board", `主 C 候选：${carry.map((c) => fmt.idName(c)).join(" / ")}`))
    body.append(row)
  }
  if (eq.length) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "装备归属（equipment）"))
    for (const e of eq) {
      const row = el("div", "opening-row")
      row.append(
        el("span", "cardchip act", fmt.idName(e.cardDefId)),
        el("span", "kw", "→"),
        el("span", "chip cat-self", fmt.idName(e.target)),
      )
      if (e.reason) row.append(el("span", "reason reason-inline", e.reason))
      box.append(row)
    }
    body.append(box)
  }
  if (sw.length) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "换人触发（switchTriggers）"))
    for (const s of sw) {
      const row = el("div", "opening-row")
      for (const c of s.when ?? []) row.append(chipFor(fmt, c))
      if (!(s.when ?? []).length) row.append(el("span", "chip cat-process", "恒真"))
      row.append(el("span", "act switchActive", `换入 ${fmt.idName(s.to)}`))
      if (s.reason) row.append(el("span", "reason reason-inline", s.reason))
      box.append(row)
    }
    body.append(box)
  }
  if (sc.length) {
    const box = el("div", "subblock")
    box.append(el("h4", null, "分回合技能链（skillChain）"))
    for (const st of sc) {
      const row = el("div", "opening-row")
      row.append(
        el("span", "chip cat-process", `R${st.round ?? "?"}`),
        el("span", "chip cat-self", fmt.idName(st.characterDefId)),
        el("span", "act useSkill", st.skillDefId != null ? fmt.idName(st.skillDefId) : (SKILL_TYPE_CN[st.skillType] ?? st.skillType ?? "技能")),
      )
      if (st.reason) row.append(el("span", "reason reason-inline", st.reason))
      box.append(row)
    }
    body.append(box)
  }
  return section
}

/* ── 顶层段（values / budget）的人话渲染：新增 / 删除 / 修改逐条列出 ── */

/**
 * `sampling.adoptionNote` 的 **`:error` 判别位**（L1-4，2026-10-10 起）。
 *
 * 词表单一来源 = `game-plan-v1.ts` 的 `sampling.adoptionNote` 文档：
 * 值 = token `inconclusive-adopted-without-strength-evidence` + 逐组 `label:verdict(n=…)`；
 * `gateVerdict = "error"`（闸根本没跑成）的组带 **`:error` 后缀**。两类读法机械可分辨：
 *   - 无 `:error` ⇒ **测了但不确定**（跑过、裁决 inconclusive，放行留痕）；
 *   - 有 `:error` ⇒ **根本没测成**（该组一条配对读数都没有），不得读作不确定性。
 *
 * 缺键 ⇒ `null`（旧产物没有这条通道，不是「闸没跑」）。
 */
export function adoptionNoteOf(sampling) {
  const note = sampling?.adoptionNote
  if (typeof note !== "string" || !note) return null
  const error = ADOPTION_NOTE_ERROR_RE.test(note)
  const groups = [...note.matchAll(/([A-Za-z0-9_.]+):(supported|rejected|inconclusive|error)/g)].map((m) => ({ label: m[1], verdict: m[2] }))
  return { note, error, kind: error ? "error" : "inconclusive", groups }
}

/** `sampling.discardBurnRisk`（③）：非空数组才返回（缺键/空数组 ⇒ null，不画「0 张」） */
export function discardBurnRiskOf(sampling) {
  const ids = sampling?.discardBurnRisk
  if (!Array.isArray(ids) || ids.length === 0) return null
  return ids.filter((x) => typeof x === "number")
}

/** `"defId:332006"` / `"tag:food"` → 人话（域外原样显示，绝不抛错） */
function valuesKeyLabel(fmt, key) {
  const s = String(key ?? "")
  const m = /^defId:(\d+)$/.exec(s)
  if (m) return `「${fmt.idName(m[1])}」`
  const t = /^tag:([A-Za-z_]+)$/.exec(s)
  if (t) return `${TAG_CN[t[1]] ?? t[1]} 类`
  return s
}

/** `PlanValueEntryV1` → `价值 3 · 每骰 −0.5`（perDie 缺省 = 0，与执行期同口径） */
function valueSpecText(spec) {
  const v = spec?.value
  const per = spec?.perDie
  return `价值 ${v ?? "—"}${per == null ? "" : ` · 每骰 ${per}`}`
}

/** 一条 values 条目（变更清单用；baseEntry 给出时标出数值旧→新） */
function renderValueEntry(fmt, entry, kind = null, baseEntry = null) {
  const row = el("div", "opening-row change-row sw-line")
  if (kind) {
    const [text, cls] = CHANGE_LABEL[kind] ?? [kind, "chg"]
    row.append(el("span", `rbadge ${cls}`, text))
  }
  row.append(el("code", "refchip", String(entry?.key ?? "")))
  row.append(el("span", "chip cat-dice", valuesKeyLabel(fmt, entry?.key)))
  if (kind === "modified" && baseEntry) {
    row.append(el("span", "delta-item warn", `${valueSpecText(baseEntry.spec)} → ${valueSpecText(entry.spec)}`))
  } else {
    row.append(el("span", "delta-item", valueSpecText(entry?.spec)))
  }
  return row
}

/** 一条 budget.perTurn 条目：WHEN 条件 chips + `diceMax` */
function renderBudgetEntry(fmt, entry, kind = null, baseEntry = null) {
  const row = el("div", "opening-row change-row sw-line")
  if (kind) {
    const [text, cls] = CHANGE_LABEL[kind] ?? [kind, "chg"]
    row.append(el("span", `rbadge ${cls}`, text))
  }
  row.append(el("code", "refchip", String(entry?.key ?? "")))
  const cur = entry?.spec ?? {}
  const base = baseEntry?.spec ?? null
  const whens = Array.isArray(cur.when) ? cur.when : []
  if (!whens.length) row.append(el("span", "chip cat-process", "恒真"))
  else {
    const changed = kind === "modified" && base ? stableStringify(base.when ?? []) !== stableStringify(cur.when ?? []) : false
    row.append(el("span", "kw", "WHEN"))
    for (const c of whens) {
      const node = chipFor(fmt, c)
      if (changed) node.classList.add("cond-new")
      row.append(node)
    }
  }
  const maxChanged = kind === "modified" && base && base.diceMax !== cur.diceMax
  const dm = el("span", `chip cat-dice${maxChanged ? " cond-new" : ""}`, `本回合骰上限 ${cur.diceMax ?? "—"}`)
  if (maxChanged) dm.title = `本代由 ${base.diceMax} 改为 ${cur.diceMax}：本回合净支付骰数达到该值时，耗骰候选被硬滤除`
  else dm.title = "本回合该侧净支付骰数达到该值时，耗骰候选被硬滤除，只余零净支出动作"
  row.append(dm)
  if (kind === "modified" && base && maxChanged) row.append(el("span", "delta-item warn", `diceMax ${base.diceMax} → ${cur.diceMax}`))
  return row
}

/** 单条 handPolicy 条目（正文与变更清单共用） */
function renderHandPolicyEntryRow(fmt, group, spec, { kind = null, baseSpec = null } = {}) {
  const row = el("div", "opening-row change-row sw-line")
  if (kind) {
    const [text, cls] = CHANGE_LABEL[kind] ?? [kind, "chg"]
    row.append(el("span", `rbadge ${cls}`, text))
  }
  const grpCls = group === "protect" ? "cat-self" : group === "preferDiscard" ? "cat-dice" : "cat-threat"
  const grpShort = group === "protect" ? "保护" : group === "preferDiscard" ? "优先弃" : "最晚回合"
  row.append(el("span", `chip ${grpCls}`, grpShort))
  if (spec?.cardDefId != null) {
    const cc = el("span", "chip cat-hand")
    const pic = cardIcon(spec.cardDefId, { size: "sm", title: fmt.idName(spec.cardDefId) })
    if (pic) cc.append(pic)
    cc.append(document.createTextNode(`「${fmt.idName(spec.cardDefId)}」`))
    cc.title = `cardDefId = ${spec.cardDefId}`
    row.append(cc)
  }
  const whens = Array.isArray(spec?.when) ? spec.when : []
  if (whens.length) {
    row.append(el("span", "kw", "IF"))
    for (const c of whens) row.append(chipFor(fmt, c))
  }
  if (group === "latePlayMaxRound") {
    const rnd = el("span", "chip cat-process", `最晚 R${spec?.round ?? "?"}`)
    rnd.title = `round > ${spec?.round ?? "?"} 时拒打该牌`
    row.append(rnd)
    if (kind === "modified" && baseSpec && baseSpec.round !== spec?.round) {
      row.append(el("span", "delta-item warn", `round ${baseSpec.round} → ${spec?.round}`))
    }
  } else {
    if (spec?.priority != null) row.append(el("span", "chip cat-process", `优先级 ${spec.priority}`))
    if (spec?.lastRound != null) row.append(el("span", "chip cat-process", `有效期 ≤R${spec.lastRound}`))
    if (kind === "modified" && baseSpec) {
      if (baseSpec.priority !== spec?.priority) row.append(el("span", "delta-item warn", `priority ${baseSpec.priority ?? 0} → ${spec?.priority ?? 0}`))
      if (baseSpec.lastRound !== spec?.lastRound) row.append(el("span", "delta-item warn", `lastRound ${baseSpec.lastRound ?? "—"} → ${spec?.lastRound ?? "—"}`))
    }
  }
  if (spec?.reason) row.append(el("span", "reason reason-inline", spec.reason))
  return row
}

function renderHandPolicyDeltaEntry(fmt, entry, kind = null, baseEntry = null) {
  return renderHandPolicyEntryRow(fmt, entry?.group, entry?.spec, { kind, baseSpec: baseEntry?.spec ?? null })
}

function localSearchKeyLabel(key) {
  if (key.startsWith("leafWeights.")) {
    const k = key.slice("leafWeights.".length)
    return `权重 · ${LOCAL_SEARCH_WEIGHT_CN[k] ?? k}`
  }
  if (key.startsWith("pruning.")) {
    const k = key.slice("pruning.".length)
    return `剪枝 · ${LOCAL_SEARCH_PRUNING_CN[k] ?? k}`
  }
  return LOCAL_SEARCH_PARAM_CN[key] ?? key
}

function formatLocalSearchVal(fmt, key, val) {
  if (val === undefined || val === null) return "—"
  if (key === "triggers" && Array.isArray(val)) return val.map((t) => LOCAL_SEARCH_TRIGGER_CN[t] ?? t).join(" / ") || "（空）"
  if (key === "candidateKinds" && Array.isArray(val)) return val.map((k) => ACTION_CN[k] ?? k).join(" / ") || "（空）"
  if (key === "when" && Array.isArray(val)) return val.length ? val.map((c) => fmt.condition(c).raw).join(" ∧ ") : "恒真"
  if (typeof val === "boolean") return val ? "是" : "否"
  return String(val)
}

function renderLocalSearchDeltaEntry(fmt, entry, kind = null, baseEntry = null) {
  const row = el("div", "opening-row change-row sw-line")
  if (kind) {
    const [text, cls] = CHANGE_LABEL[kind] ?? [kind, "chg"]
    row.append(el("span", `rbadge ${cls}`, text))
  }
  row.append(el("code", "refchip", String(entry?.key ?? "")))
  row.append(el("span", "chip cat-process", localSearchKeyLabel(String(entry?.key ?? ""))))
  if (kind === "modified" && baseEntry) {
    row.append(el("span", "delta-item warn", `${formatLocalSearchVal(fmt, entry?.key, baseEntry.value)} → ${formatLocalSearchVal(fmt, entry?.key, entry?.value)}`))
  } else {
    row.append(el("span", "delta-item", formatLocalSearchVal(fmt, entry?.key, entry?.value)))
  }
  return row
}

/**
 * 顶层段（values / budget / handPolicy / localSearch）的变更块。**整段新增/删除时逐条列全**。
 */
function renderPlanSectionDelta(fmt, s) {
  const wrap = el("div", "subblock section-delta")
  wrap.dataset.group = s.key
  wrap.dataset.planSection = s.key
  const head = el("h4")
  head.append(
    document.createTextNode(s.label),
    el("span", "tag", s.status === "added" ? "整段新增" : s.status === "removed" ? "整段删除" : `${s.counts.changed} 项变动`),
  )
  wrap.append(head)
  const counts = el("div", "change-counts")
  const mk = (cls, n, label) => {
    const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
    b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
    return b
  }
  counts.append(mk("add", s.counts.added, "新增条目"), mk("mod", s.counts.modified, "改写条目"), mk("del", s.counts.removed, "删除条目"), mk("rsn", s.counts.same, "未变条目"))
  wrap.append(counts)

  const render =
    s.key === "values"
      ? renderValueEntry
      : s.key === "budget"
        ? renderBudgetEntry
        : s.key === "handPolicy"
          ? renderHandPolicyDeltaEntry
          : renderLocalSearchDeltaEntry
  for (const j of s.added) wrap.append(render(fmt, s.curList[j], "added"))
  for (const m of s.modified) wrap.append(render(fmt, s.curList[m.curIndex], "modified", s.baseList[m.baseIndex]))
  for (const i of s.removed) wrap.append(render(fmt, s.baseList[i], "removed"))

  const jumpMap = {
    values: ["跳到价值表与骰预算", '[data-section="plansections"]'],
    budget: ["跳到价值表与骰预算", '[data-section="plansections"]'],
    handPolicy: ["跳到手牌策略", '[data-section="handpolicy"]'],
    localSearch: ["跳到局部搜索", '[data-section="localsearch"]'],
  }
  const [jumpText, jumpSel] = jumpMap[s.key] ?? ["跳到对应章节", '[data-section="plansections"]']
  const jump = el("button", "fchip", jumpText)
  jump.addEventListener("click", () => document.querySelector(jumpSel)?.scrollIntoView({ block: "start", behavior: "smooth" }))
  wrap.append(jump)
  return wrap
}

/** 变更正文：开局变动 + 顶层段（values / budget）+ 逐组（全局链 / 各阶段）清单。面板与时间线共用，保证同一口径 */
function renderDeltaBody(fmt, delta, basePlan, curPlan, { allGroups = false } = {}) {
  const box = el("div")
  const mt = delta.totals.mesh
  if (mt && (mt.added || mt.removed || mt.changed || mt.edgesAdded || mt.removed || mt.edgesChanged || mt.introduced || mt.dropped)) {
    const mb = el("div", "subblock")
    mb.dataset.group = "mesh"
    const head = el("h4")
    head.append(
      document.createTextNode("意图网（intents）"),
      el("span", "tag", mt.introduced ? "整段新增（V1 → V2）" : mt.dropped ? "整段删除" : `${mt.added + mt.removed + mt.changed} 项变动`),
    )
    mb.append(head)
    const counts = el("div", "change-counts")
    const mk = (cls, n, label) => {
      const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
      b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
      return b
    }
    counts.append(
      mk("add", mt.added, "新增意图"),
      mk("mod", mt.changed, "改写意图"),
      mk("del", mt.removed, "删除意图"),
      mk("chg", mt.edgesAdded, "新增边"),
      mk("chg", mt.edgesChanged, "改写边"),
      mk("del", mt.edgesRemoved, "删除边"),
      mk("rsn", mt.same, "未变意图"),
    )
    mb.append(counts)
    const meshDelta = delta.mesh
    if (meshDelta?.added?.length) {
      const l = el("div", "intent-line")
      l.append(el("span", "kw", "＋新增"), el("span", null, meshDelta.added.map((n) => n.id).join("、")))
      mb.append(l)
    }
    if (meshDelta?.removed?.length) {
      const l = el("div", "intent-line")
      l.append(el("span", "kw", "−删除"), el("span", null, meshDelta.removed.map((n) => n.id).join("、")))
      mb.append(l)
    }
    for (const c of meshDelta?.changed ?? []) {
      const l = el("div", "intent-line mesh-delta-line")
      l.append(el("code", "intent-id", c.cur.id))
      for (const f of c.fields) {
        if (f.conds) l.append(el("span", "delta-item warn", `${f.key} 条件变化`))
        else if (f.key === "evidence") l.append(el("span", "delta-item", `evidence: ${evidenceText(f.from)} → ${evidenceText(f.to)}`))
        else if (f.key === "phaseClass") l.append(el("span", "delta-item warn", `阶段类别: ${PHASE_CLASS_CN[f.from] ?? f.from ?? "未标"} → ${PHASE_CLASS_CN[f.to] ?? f.to ?? "未标"}`))
        else if (f.key === "allowEarlyEndForInitiative") l.append(el("span", "delta-item warn", `提前结束抢先手: ${f.from ? "是" : "否"} → ${f.to ? "是" : "否"}`))
        else if (f.key === "handPolicy") l.append(el("span", "delta-item warn", "意图手牌策略变化"))
        else if (f.key === "horizon") {
          const hr = (h) => (h ? `${h.min ?? "—"}–${h.max ?? "—"}` : "无闸")
          l.append(el("span", "delta-item", `动作数闸: ${hr(f.from)} → ${hr(f.to)}`))
        } else l.append(el("span", "delta-item warn", `${f.key}: ${JSON.stringify(f.from)} → ${JSON.stringify(f.to)}`))
      }
      if (c.counts.changed) l.append(el("span", "delta-item warn", `局部规则 +${c.counts.added} ~${c.counts.modified} −${c.counts.removed}`))
      if (c.edgesAdded.length) l.append(el("span", "delta-item", `边 +${c.edgesAdded.map((e) => e.to).join("/")}`))
      if (c.edgesRemoved.length) l.append(el("span", "delta-item flag-off", `边 −${c.edgesRemoved.map((e) => e.to).join("/")}`))
      if (c.edgesChanged.length) l.append(el("span", "delta-item", `边改 ${c.edgesChanged.map((e) => e.to).join("/")}`))
      mb.append(l)
    }
    const jump = el("button", "fchip", "跳到意图网")
    jump.addEventListener("click", () => document.querySelector('[data-section="mesh"]')?.scrollIntoView({ block: "start", behavior: "smooth" }))
    mb.append(jump)
    box.append(mb)
  }
  if (delta.totals.openingChanged > 0) {
    const ob = el("div", "subblock")
    ob.append(el("h4", null, "开局与替补变动", el("span", "tag", "出战 / 换牌 / 重掷 / 选牌 / 阵亡补位")))
    const labelMap = { chooseActive: "出战角色", mulligan: "换牌", reroll: "重掷", selectCard: "选牌", onDefeatChooseActive: "阵亡补位" }
    const listOf = (planObj, key) =>
      key === "selectCard"
        ? (planObj?.selectCard ?? [])
        : key === "onDefeatChooseActive"
          ? (planObj?.onDefeatChooseActive ?? [])
          : (planObj?.opening?.[key] ?? [])
    for (const key of ["chooseActive", "mulligan", "reroll", "selectCard", "onDefeatChooseActive"]) {
      const d = delta.opening[key]
      if (!d || d.changed === 0) continue
      const line = el("div", "opening-row change-row")
      line.append(el("span", "change-head inline", labelMap[key]))
      line.append(el("span", "rbadge add", `+${d.added.length}`), el("span", "rbadge del", `−${d.removed.length}`))
      ob.append(line)
      for (const i of d.added) ob.append(renderOpeningSummary(fmt, key, listOf(curPlan, key)[i], "added"))
      for (const i of d.removed) ob.append(renderOpeningSummary(fmt, key, listOf(basePlan, key)[i], "removed"))
    }
    box.append(ob)
  }
  for (const s of delta.sections ?? []) {
    // 与规则组同纪律：面板视图只列**动过**的段（时间线用 allGroups 全列）
    if (!allGroups && !s.counts.changed && !s.status) continue
    box.append(renderPlanSectionDelta(fmt, s))
  }
  for (const g of delta.groups) {
    if (!allGroups && g.counts.changed === 0 && !g.gateChanged && !g.status) continue
    const wrap = el("div", "subblock")
    wrap.dataset.group = g.key
    const head = el("h4")
    head.append(document.createTextNode(g.label), el("span", "tag", `${g.counts.changed} 项变动`))
    wrap.append(head, renderChangeGroups(fmt, g))
    box.append(wrap)
  }
  if (!box.childNodes.length) box.append(el("div", "muted", "本代没有任何改动（与上一代逐字相同）。"))
  return box
}

/**
 * ⓪ 本代变更面板：计数 + 只看变动开关 + 跳转 + 变更正文
 */
function renderChangePanel(fmt, baseTree, basePlan, curTree, curPlan, delta) {
  // 同代不同单元（并排对比）时，「r0 ← r0」没有信息量，改用单元名作两端标签
  const sameGen = baseTree.gen === curTree.gen
  const from = sameGen ? `${baseTree.unit} ${baseTree.gen}` : baseTree.gen
  const to = sameGen ? `${curTree.unit} ${curTree.gen}` : curTree.gen
  const section = sec(
    `⓪ 变更（${to} ← ${from}）`,
    sameGen
      ? "并排对比：右窗格相对左窗格的全部差异 · 计数含全局链 / 各阶段 / 意图网 · 逐条列出新增 / 修改 / 删除"
      : "自动对比上一代（锦标赛 rN←r(N-1) / 实验 run 前一个手臂）· 计数含全局链 / 各阶段 / 意图网 · 逐条列出新增 / 修改 / 删除",
    true,
  )
  section.dataset.section = "change"
  const body = section.__body

  const sum = el("div", "change-summary")
  sum.append(changeCountsRow(delta.totals))
  if (delta.totals.openingChanged > 0) {
    const o = el("span", "ccount mod")
    o.append(el("b", null, String(delta.totals.openingChanged)), document.createTextNode(" 开局变动"))
    o.title = "出战 / 换牌 / 重掷 有改动，明细见下"
    sum.append(o)
  }
  const mt = delta.totals.mesh
  if (mt) {
    if (mt.introduced) {
      const o = el("span", "ccount add")
      o.append(el("b", null, "V2"), document.createTextNode(" 意图网整段新增"))
      o.title = "上一代是纯 V1 形态（无 intents），本代引入了意图网"
      sum.append(o)
    } else if (mt.dropped) {
      const o = el("span", "ccount del")
      o.append(el("b", null, "V1"), document.createTextNode(" 意图网整段删除"))
      sum.append(o)
    } else if (mt.added + mt.removed + mt.changed > 0) {
      const o = el("span", "ccount mod")
      o.append(el("b", null, String(mt.added + mt.removed + mt.changed)), document.createTextNode(" 意图网变动"))
      o.title = `意图：+${mt.added} ~${mt.changed} −${mt.removed} · 边：+${mt.edgesAdded} ~${mt.edgesChanged} −${mt.edgesRemoved}`
      sum.append(o)
    }
  }
  const SECTION_SHORT = { values: "价值表", budget: "骰预算", handPolicy: "手牌策略", localSearch: "局部搜索" }
  for (const s of delta.sections ?? []) {
    if (!s.counts.changed) continue
    const o = el("span", `ccount ${s.status === "added" ? "add" : s.status === "removed" ? "del" : "mod"}`)
    const label = SECTION_SHORT[s.key] ?? s.label ?? s.key
    o.append(el("b", null, String(s.counts.changed)), document.createTextNode(` ${label}段变动`))
    o.title = s.status === "added" ? `${s.label}：本代整段新增（上一代无此顶层键）` : s.status === "removed" ? `${s.label}：本代整段删除（顶层键被摘掉，执行期行为回到缺省）` : `${s.label}：+${s.counts.added} ~${s.counts.modified} −${s.counts.removed}`
    sum.append(o)
  }
  body.append(sum)

  const tools = el("div", "change-tools")
  const only = el("button", `btn btn-mini${state.onlyChanges ? " is-on" : ""}`, state.onlyChanges ? "只看变动：开" : "只看变动")
  only.title = "隐藏未变动的规则，只留本代改过的"
  only.addEventListener("click", () => {
    state.onlyChanges = !state.onlyChanges
    const cb = $("opt-onlychanges")
    if (cb) cb.checked = state.onlyChanges
    void renderMain()
  })
  tools.append(only, el("span", "muted", "跳转："))
  if (delta.totals.mesh && (delta.totals.mesh.added + delta.totals.mesh.removed + delta.totals.mesh.changed > 0 || delta.totals.mesh.introduced || delta.totals.mesh.dropped)) {
    const b = el("button", "fchip", `意图网 ${delta.totals.mesh.added + delta.totals.mesh.removed + delta.totals.mesh.changed || "新增"}`)
    b.addEventListener("click", () => document.querySelector('[data-section="mesh"]')?.scrollIntoView({ block: "start", behavior: "smooth" }))
    tools.append(b)
  }
  for (const s of delta.sections ?? []) {
    if (!s.counts.changed) continue
    const label = SECTION_SHORT[s.key] ?? s.label ?? s.key
    const b = el("button", "fchip", `${label}${s.status === "added" ? " 新增" : s.status === "removed" ? " 删除" : ` ${s.counts.changed}`}`)
    b.addEventListener("click", () => document.querySelector(`[data-plan-section="${s.key}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    tools.append(b)
  }
  for (const g of delta.groups) {
    if (g.counts.changed === 0 && !g.gateChanged && !g.status) continue
    const b = el("button", "fchip", `${g.label} ${g.counts.changed}`)
    b.addEventListener("click", () => document.querySelector(`[data-group="${g.key}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    tools.append(b)
  }
  body.append(tools)
  body.append(renderDeltaBody(fmt, delta, basePlan, curPlan))
  return section
}

/**
 * 规则卡上的「实战读数」徽章：命中次数（来自 run 目录 summary.json 的 perRuleHits）。
 * `hits` 为 null（没跑过 / 没证据）时完全不渲染，不显示 0——0 与「没数据」必须分开。
 * `keyOrSpec` 可为字符串（既有直传键）或规则坐标对象（自动兼容 V3 分层前缀键与无前缀旧键）。
 */
function hitBadge(hits, keyOrSpec, thenMiss = null) {
  if (!hits) return null
  let key
  let n
  if (typeof keyOrSpec === "string") {
    key = keyOrSpec
    n = hits[key]
  } else {
    const res = resolveRuleHit(hits, keyOrSpec)
    key = res.key
    n = res.count
  }
  const missCount = thenMiss && thenMiss[key] != null ? thenMiss[key] : null
  const b = el("span", `hit-badge${n ? "" : " is-zero"}`)
  b.append(svgIcon("TriggerIcon") ?? document.createTextNode(""))
  b.append(el("b", null, n == null ? "—" : String(n)))
  b.append(document.createTextNode(" 次命中"))
  b.title =
    n == null
      ? `本 run 组从未命中该规则（键 ${key}）` + (missCount != null ? `\n动作不可执行落空（thenMiss）：${missCount} 次` : "")
      : `实战命中 ${n} 次（规则归因键 ${key}）` + (missCount != null ? `\n动作不可执行落空（thenMiss）：${missCount} 次` : "")
  return b
}

/**
 * 规则链渲染；rules 为原始规则数组，match 为 matchChains 结果（可空）；baseRules 供改写明细用。
 * `hits` + `hitKey` 同时给出时，每条规则附「实战命中 N 次」（证据来自 battles run 的 perRuleHits）。
 */
function renderChain(fmt, rules, { match = null, baseRules = null, shadowed = null, layerTag = null, hits = null, thenMiss = null, hitKey = null } = {}) {
  const chain = el("div", "chain")
  const sorted = [...(rules ?? [])].map((r, i) => ({ r, i })).sort((a, b) => (a.r.priority ?? 0) - (b.r.priority ?? 0) || a.i - b.i)

  for (const { r, i } of sorted) {
    const row = el("article", "rule")
    const idx = el("div", "rule-idx", String(r.priority ?? "?"))
    const card = el("div", "rule-card")
    // 单一 .rule-badges 容器：避免命中/变更/遮蔽三个绝对定位盒子彼此覆盖
    const badges = el("div", "rule-badges")
    if (hits && hitKey) {
      const hb = hitBadge(hits, hitKey(r), thenMiss)
      if (hb) badges.append(hb)
    }
    const d = match?.byIndex?.get(i)
    // matchChains：不在 byIndex 里即「本代新增」（removed 只出现在 base 侧）
    const status = match ? (d?.status ?? "added") : null
    if (match) {
      card.dataset.status = status === "same" ? "" : status
      card.dataset.changed = status === "same" ? "0" : "1"
      if (status !== "same") {
        const [text, cls] = CHANGE_LABEL[status] ?? [status, "chg"]
        const b = el("span", `rbadge ${cls}`, text)
        b.title = CHANGE_TITLE[status] ?? ""
        if (status === "modified" && d?.basis === "case+similarity") {
          b.title = `${CHANGE_TITLE.modified}\n匹配依据：action_case 相同 + 条件相似度 ${(d.similarity ?? 0).toFixed(2)}（非逐字同动作）`
        }
        badges.append(b)
      }
    }
    if (shadowed?.has(i)) {
      card.classList.add("is-shadowed")
      badges.append(el("span", "rbadge shadow", "遮蔽"))
    }
    if (badges.childNodes.length) card.append(badges)

    const whenLine = el("div", "rule-line")
    whenLine.append(el("span", "kw", "WHEN"))
    const whens = Array.isArray(r.when) ? r.when : []
    // layerTag 是**文本**（层归属标注）；传元素进来会被 textContent 变成 "[object …]"
    if (layerTag) whenLine.append(el("span", "chip layer-tag", layerTag))
    if (r.insertBefore) {
      const ib = el("span", "chip v4-tag", `插入锚点 ${r.insertBefore}`)
      ib.title = `V4 insertBefore：声明插在规则 ${r.insertBefore} 之前`
      whenLine.append(ib)
    }
    // 改写时把条件集合差直接标在 WHEN 行：新增条件绿色、被删条件红删除线
    const delta = match && d && baseRules && status !== "added" && status !== "same" ? ruleDelta(baseRules[d.baseIndex], r) : null
    const addedKeys = new Set((delta?.condAdded ?? []).map(conditionKey))
    if (whens.length === 0) whenLine.append(el("span", "chip cat-process", "恒真（无条件）"))
    else
      for (const c of whens) {
        const node = chipFor(fmt, c)
        if (addedKeys.has(conditionKey(c))) {
          node.classList.add("cond-new")
          node.title = `${node.title}（本代新增条件）`
        }
        whenLine.append(node)
      }
    for (const c of delta?.condRemoved ?? []) {
      const node = chipFor(fmt, c)
      node.classList.add("cond-gone")
      node.title = `${node.title}（本代删除条件）`
      whenLine.append(node)
    }
    card.append(whenLine)

    const thenLine = el("div", "rule-line")
    thenLine.append(el("span", "kw", "THEN"))
    const a = fmt.action(r.then)
    const actNode = actionNode(a)
    if (delta && delta.thenFields.length) actNode.classList.add("act-changed")
    thenLine.append(actNode)
    if (a.target) thenLine.append(el("span", "mod", a.target))
    for (const m of a.mods) thenLine.append(el("span", "mod", m))
    card.append(thenLine)
    const flags = flagLine(r)
    if (flags) card.append(flags)

    if (r.reason) card.append(el("p", "reason", r.reason))
    if (delta && deltaHasChanges(delta)) card.append(renderRuleDeltaLine(fmt, delta))
    if (shadowed?.has(i)) {
      const sh = sorted.findIndex((x) => x.i === shadowed.get(i))
      card.append(
        el(
          "p",
          "shadow-note",
          `静态不可达：第 ${sh + 1} 条（priority ${rules[shadowed.get(i)]?.priority}）的条件是它的子集，前序已命中。`,
        ),
      )
    }

    card.dataset.text = fmt.ruleText(r)
    // 上一代的文本也进检索面：按旧卡名/旧阈值搜索也能命中「被改写过」的规则
    if (match && d && baseRules?.[d.baseIndex]) card.dataset.baseText = fmt.ruleText(baseRules[d.baseIndex])
    row.append(idx, card)
    chain.append(row)
  }
  return chain
}

/* ────────────────────── 渲染：意图网（GamePlanV2） ────────────────────── */

const SVG_NS = "http://www.w3.org/2000/svg"
function svgEl(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, String(v))
  return n
}

/**
 * trace 的规则归因键（`rule-key.ts` 的 formatRuleKey 的**只读复刻**）。
 * 只在「把 summary.json 的 perRuleHits 贴到规则卡上」这一处用；键格式改动时
 * 这里要跟着改（口径唯一来源仍是 rule-key.ts，本文件不产生键、只消费）。
 */
export function ruleHitKey({ scope = "global", priority, phaseId = null, intentId = null, layerPrefix = null } = {}) {
  const bare =
    scope === "phase"
      ? `phase:${phaseId ?? "?"}:${priority}`
      : scope === "opening"
        ? "opening:0"
        : scope === "script"
          ? `script:${priority}`
          : `global:${priority}`
  if (intentId) return `${layerPrefix ?? ""}intent:${intentId}:${bare}`
  return `${layerPrefix ?? ""}${bare}`
}

/**
 * 在 perRuleHits 中解析规则命中数：兼容 WP1/V3 分层意图键（`general:intent:...` /
 * `single:<label>:intent:...`）与旧无层前缀键（`intent:...` / `global:...`）。
 */
export function resolveRuleHit(hits, { scope = "global", priority, phaseId = null, intentId = null, layer = null, label = null } = {}) {
  if (!hits) return { key: ruleHitKey({ scope, priority, phaseId, intentId }), count: null }
  const lp = layer === "general" ? "general:" : layer === "single" && label ? `single:${label}:` : null
  const candidates = []
  if (lp) candidates.push(ruleHitKey({ scope, priority, phaseId, intentId, layerPrefix: lp }))
  candidates.push(ruleHitKey({ scope, priority, phaseId, intentId }))
  for (const k of candidates) {
    if (hits[k] != null) return { key: k, count: hits[k] }
  }
  return { key: candidates[0], count: null }
}

/** 意图 kind → 徽章（未知 kind 原样显示，不吞） */
function kindBadge(kind) {
  if (!kind) return el("span", "badge kind-badge kind-none", "未标注")
  const b = el("span", `badge kind-badge kind-${INTENT_KIND_LIST.includes(kind) ? kind : "other"}`, INTENT_KIND_CN[kind] ?? kind)
  b.title = `kind=${kind}（纯语义标注：不进入执行分支、不进入打分）`
  const ico = svgIcon(INTENT_KIND_ICON[kind])
  if (ico) b.prepend(ico)
  return b
}

/**
 * 入口仲裁带：**谁先被求值**是意图网读法的第一性问题（顺序无语义，一切由
 * entry_priority 决定）。这里按求值序逐行列出，并把「被恒真入口遮蔽」标出来。
 */
function renderEntryStrip(fmt, mesh) {
  const box = el("div", "entry-strip")
  const head = el("div", "entry-strip-head")
  head.append(
    el("span", "kw", "入口仲裁"),
    el("span", "muted", `按 entry_priority 降序（大者先）· ${mesh.effectiveEntries.length}/${mesh.nodes.length} 个有效入口`),
  )
  if (mesh.tautologicalEntry) {
    head.append(
      el(
        "span",
        "rbadge shadow",
        `恒真入口 ${mesh.tautologicalEntry.id} 屏蔽其后 ${mesh.shadowedEntries.length} 个`,
      ),
    )
  }
  if (mesh.duplicateEntryPriority.length) {
    head.append(el("span", "rbadge mod", `entry_priority 重复：${mesh.duplicateEntryPriority.join(", ")}`))
  }
  box.append(head)

  mesh.entryOrder.forEach((n, i) => {
    const row = el("div", "entry-row")
    row.append(el("span", "entry-rank", `#${i + 1}`))
    row.append(el("span", "entry-pri", String(n.entryPriority ?? "—")))
    row.append(kindBadge(n.kind))
    const id = el("code", "intent-id", n.id)
    id.addEventListener("click", () => document.getElementById(`intent-${n.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    id.title = "跳到该意图的规则卡"
    row.append(id)
    if (mesh.shadowedIds.has(n.id)) row.append(el("span", "rbadge shadow", "被遮蔽"))
    row.append(el("span", "kw", "WHEN"))
    if (!n.entryWhen.length) row.append(el("span", "chip cat-process", "恒真（无条件）"))
    else for (const c of n.entryWhen) row.append(chipFor(fmt, c))
    row.append(el("span", "entry-meta", `${n.rules.length} 条局部规则 · ${n.edges.length} 条出边`))
    box.append(row)
  })
  return box
}

/**
 * 分层布局（纯展示，不参与任何判据）。
 *
 * 两个都不能省的约束：
 *  - **入口不能全塞进第 0 层**。V2 的意图几乎个个带 `entry_when`（都是合法入口），
 *    若把它们都当种子，BFS 第一次触达时目标早已在第 0 层，整张图就塌成一列——
 *    实测 `d0s1-v2` 4 个意图全在第 0 层，画出来是 206×304 的竖条，被 `width:100%`
 *    拉伸后成了 1374×2028 px 的巨幅。
 *  - **回边不能把层数推爆**。意图网普遍有环（`burst_now → pivot_burst → burst_now`），
 *    最长路径分层在有环图上不收敛。故走带「栈上即回边」判定的下降：
 *    只在目标不在当前 DFS 栈上时推进一层，环被就地剪掉，深度自然收敛。
 *
 * 于是得到的是「按入口优先级展开的有向无环骨架」：入口在第 0 列，
 * 后继依次往右，回边只是不参与分层（边照画）。一次都没触达的（不可达/被遮蔽）
 * 落到最后一列，单独看一眼。
 */
export function layoutMesh(mesh, { maxLevel = 6 } = {}) {
  const level = new Map()
  const roots = mesh.effectiveEntries.length
    ? mesh.effectiveEntries
    : mesh.nodes.filter((n) => (mesh.incoming.get(n.id) ?? []).length === 0)
  const stack = new Set()
  const visit = (id, lv) => {
    if (lv > maxLevel) return
    const node = mesh.byId.get(id)
    if (!node) return
    const cur = level.get(id)
    if (cur != null && cur >= lv) return
    level.set(id, lv)
    stack.add(id)
    for (const e of node.edges) {
      if (!mesh.byId.has(e.to) || stack.has(e.to)) continue // 回边：剪掉，只影响分层不影响绘制
      visit(e.to, lv + 1)
    }
    stack.delete(id)
  }
  for (const n of roots) visit(n.id, 0)

  const reached = Math.max(0, ...mesh.nodes.filter((n) => level.has(n.id)).map((n) => level.get(n.id)))
  for (const n of mesh.nodes) if (!level.has(n.id)) level.set(n.id, reached + 1)
  const cols = new Map()
  for (const n of mesh.nodes) {
    const lv = level.get(n.id)
    if (!cols.has(lv)) cols.set(lv, [])
    cols.get(lv).push(n)
  }
  // 列内排序：入口优先级降序（同列内谁先激活一目了然）
  for (const list of cols.values()) list.sort((a, b) => (b.entryPriority ?? -Infinity) - (a.entryPriority ?? -Infinity) || a.idx - b.idx)
  return { level, cols, maxLevel: Math.max(reached, ...[...cols.keys()]) }
}

const MESH_NODE_W = 178
const MESH_NODE_H = 54
const MESH_GAP_X = 74
const MESH_GAP_Y = 20
const MESH_PAD = 14
/** 意图图的可读宽度下限：窗格窄于此就横向滚动，而不是把 12px 的节点文字缩成蚂蚁 */
const MESH_MIN_W = 720

/**
 * 意图图（SVG）。为什么值得画一张图：V2 的 `intents[]` **顺序无语义**，
 * 谁接谁只由 `next` 边决定；只看卡片列表会丢掉「入口 → 各意图 → 再回边」的骨架。
 * 节点按分层从左到右，边带 priority 与条件摘要（完整条件在 `<title>` 里）。
 */
function renderMeshGraph(fmt, mesh) {
  const { cols, maxLevel } = layoutMesh(mesh)
  const rows = Math.max(1, ...[...cols.values()].map((l) => l.length))
  const width = MESH_PAD * 2 + (maxLevel + 1) * MESH_NODE_W + maxLevel * MESH_GAP_X
  const height = MESH_PAD * 2 + rows * MESH_NODE_H + (rows - 1) * MESH_GAP_Y

  const pos = new Map()
  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "mesh-svg",
    role: "img",
    // `xMinYMin` 而不是默认的居中：容器比图宽时内容靠左，不被推到右边去
    preserveAspectRatio: "xMinYMin meet",
  })
  // 尺寸三态（**不放大**是重点）：
  //   窗格比图宽   → 按图的原生宽度渲染。`width:100%` 在这里是错的：viewBox 一旦被
  //                  拉伸到容器宽，高度会按比例成倍膨胀——实测 206×304 的窄高图
  //                  在 1374px 窗格里被铺成 1374×2028 px 的巨幅
  //   窗格比图窄   → 跟着窗格缩（`height:auto` 保持比例）
  //   窗格窄到读不清 → 兜住 720px 下限，超出部分由 .mesh-graph 横向滚动接住，
  //                  而不是把字缩成蚂蚁（下限也不超过图本身，窄图不会被撑大）
  svg.style.width = `${width}px`
  svg.style.maxWidth = `max(100%, min(${width}px, ${MESH_MIN_W}px))`
  const defs = svgEl("defs")
  const marker = svgEl("marker", { id: "mesh-arrow", viewBox: "0 0 10 10", refX: "9", refY: "5", markerWidth: "7", markerHeight: "7", orient: "auto-start-reverse" })
  marker.append(svgEl("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "mesh-arrowhead" }))
  defs.append(marker)
  svg.append(defs)

  for (const [lv, list] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    const colH = list.length * MESH_NODE_H + (list.length - 1) * MESH_GAP_Y
    const y0 = MESH_PAD + (height - MESH_PAD * 2 - colH) / 2
    list.forEach((n, i) => {
      pos.set(n.id, {
        x: MESH_PAD + lv * (MESH_NODE_W + MESH_GAP_X),
        y: y0 + i * (MESH_NODE_H + MESH_GAP_Y),
        node: n,
      })
    })
  }

  const edgeLayer = svgEl("g", { class: "mesh-edges" })
  const nodeLayer = svgEl("g", { class: "mesh-nodes" })
  svg.append(edgeLayer, nodeLayer)

  for (const e of mesh.edges) {
    const a = pos.get(e.from)
    const b = pos.get(e.to)
    if (!a || !b) continue
    const x1 = a.x + MESH_NODE_W
    const y1 = a.y + MESH_NODE_H / 2
    const x2 = b.x
    const y2 = b.y + MESH_NODE_H / 2
    const forward = x2 > x1 + 8
    let d
    if (e.from === e.to) {
      const r = 26
      d = `M ${x1} ${y1} C ${x1 + r} ${y1 - r}, ${x1 + r} ${y1 + r}, ${x1} ${y1 + 12}`
    } else if (forward) {
      const dx = Math.max(24, (x2 - x1) / 2)
      d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
    } else {
      // 回边/同列：从底部绕到目标底部
      const yb = Math.max(a.y, b.y) + MESH_NODE_H + 12
      d = `M ${a.x + MESH_NODE_W / 2} ${a.y + MESH_NODE_H} C ${a.x + MESH_NODE_W / 2} ${yb}, ${b.x + MESH_NODE_W / 2} ${yb}, ${b.x + MESH_NODE_W / 2} ${b.y + MESH_NODE_H}`
    }
    const shadowedBy = mesh.shadowedEdges.get(edgeKey(e))
    const dangling = !mesh.byId.has(e.to)
    const path = svgEl("path", {
      d,
      class: `mesh-edge${shadowedBy ? " is-shadowed" : ""}${dangling ? " is-dangling" : ""}`,
      "marker-end": "url(#mesh-arrow)",
    })
    const tip = document.createElementNS(SVG_NS, "title")
    tip.textContent = `→ ${e.to} · priority ${e.priority ?? "—"}${e.condition.length ? `\nWHEN ${e.condition.map((c) => fmt.condition(c).raw).join(" ∧ ")}` : "\nWHEN 恒真"}${
      shadowedBy ? `\n⚠ 被同源更高优先级的 → ${shadowedBy.to}（priority ${shadowedBy.priority}）恒真遮蔽` : ""
    }${dangling ? "\n⚠ 目标意图不存在（声明边未闭合）" : ""}`
    path.append(tip)
    edgeLayer.append(path)

    const mx = forward ? (x1 + x2) / 2 : a.x + MESH_NODE_W / 2
    const my = forward ? (y1 + y2) / 2 - 5 : Math.max(a.y, b.y) + MESH_NODE_H + 8
    const lab = svgEl("text", { x: mx, y: my, class: "mesh-edge-label", "text-anchor": "middle" })
    lab.textContent = String(e.priority ?? "—")
    edgeLayer.append(lab)
  }

  for (const n of mesh.nodes) {
    const p = pos.get(n.id)
    if (!p) continue
    const g = svgEl("g", {
      class: `mesh-node${mesh.shadowedIds.has(n.id) ? " is-shadowed" : ""}${n.kind ? ` kind-${n.kind}` : " kind-none"}`,
      transform: `translate(${p.x} ${p.y})`,
      tabindex: "0",
    })
    const tip = document.createElementNS(SVG_NS, "title")
    tip.textContent = `${n.id}${n.label ? ` · ${n.label}` : ""}\nkind=${n.kind ?? "未标注"}${n.phaseClass ? ` · 阶段=${PHASE_CLASS_CN[n.phaseClass] ?? n.phaseClass}` : ""}${n.allowEarlyEndForInitiative ? " · 允许提前结束抢先手" : ""} · 入口 priority ${n.entryPriority ?? "—"}\n${n.rules.length} 条局部规则 · ${n.edges.length} 条出边`
    if (n.handPolicy) {
      const hpN = (n.handPolicy.protect?.length ?? 0) + (n.handPolicy.preferDiscard?.length ?? 0) + (n.handPolicy.latePlayMaxRound?.length ?? 0)
      if (hpN) tip.textContent += `\n局部手牌策略 ${hpN} 项`
    }
    if (n.script) {
      tip.textContent += `\n脚本 ${n.script.steps.length} 步 · 耗尽后 ${
        n.script.afterExhausted === "restart" ? "循环复位（游标归零重跑）" : "交回局部规则链"
      }`
    }
    g.append(tip)
    g.append(svgEl("rect", { width: MESH_NODE_W, height: MESH_NODE_H, rx: 9, class: "mesh-node-box" }))
    const t1 = svgEl("text", { x: 11, y: 21, class: "mesh-node-id" })
    const maxIdLen = n.phaseClass || mesh.shadowedIds.has(n.id) ? 17 : 22
    t1.textContent = n.id.length > maxIdLen ? `${n.id.slice(0, maxIdLen - 1)}…` : n.id
    const t2 = svgEl("text", { x: 11, y: 40, class: "mesh-node-sub" })
    const kindText = n.kind ? (INTENT_KIND_CN[n.kind] ?? n.kind) : "未标注"
    t2.textContent = `${kindText} · 规则 ${n.rules.length} · 出边 ${n.edges.length}`
    g.append(t1, t2)
    if (n.phaseClass) {
      const px = mesh.shadowedIds.has(n.id) ? MESH_NODE_W - 40 : MESH_NODE_W - 11
      const tp = svgEl("text", { x: px, y: 21, class: `mesh-node-phase phase-${n.phaseClass}`, "text-anchor": "end" })
      tp.textContent = PHASE_CLASS_SHORT[n.phaseClass] ?? n.phaseClass
      g.append(tp)
    }
    // 脚本徽章（§5）：步数 + restart（循环复位）。restart 是 P2 新增事件，
    // 与 exhausted 互斥——同一拍只落一个，故节点上只标一个符号。
    if (n.script) {
      const restart = n.script.afterExhausted === "restart"
      const t4 = svgEl("text", { x: MESH_NODE_W - 11, y: 40, class: `mesh-node-script${restart ? " is-restart" : ""}`, "text-anchor": "end" })
      t4.textContent = `脚本 ${n.script.steps.length}${restart ? " ↻" : ""}`
      g.append(t4)
    }
    if (mesh.shadowedIds.has(n.id)) {
      const t3 = svgEl("text", { x: MESH_NODE_W - 11, y: 21, class: "mesh-node-warn", "text-anchor": "end" })
      t3.textContent = "遮蔽"
      g.append(t3)
    }
    g.addEventListener("click", () => document.getElementById(`intent-${n.id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    nodeLayer.append(g)
  }

  const wrap = el("div", "mesh-graph")
  wrap.dataset.nodes = String(mesh.nodes.length)
  wrap.dataset.cols = String(maxLevel + 1)
  wrap.dataset.rows = String(rows)
  wrap.append(svg)
  const legend = el("div", "mesh-graph-legend muted")
  if (maxLevel === 0 && mesh.nodes.length > 1) {
    legend.append(
      el(
        "span",
        null,
        mesh.edges.length === 0
          ? "本树没有声明边：全部意图都是互相独立的入口，故并作一列（顺序 = entry_priority 降序）"
          : "全部意图都只能靠入口仲裁进入（声明边都在已访问节点之间），故并作一列",
      ),
    )
  } else {
    legend.append(
      el("span", null, "分层：左边一列 = 入口意图（E_eff），沿声明边展开往右（回边不参与分层，避免层数发散）"),
      el("span", null, "· 末尾一列 = 从入口不可达的意图"),
    )
  }
  legend.append(
    el("span", null, `· 图的原始尺寸 ${width}×${height}，比窗格窄就按原尺寸显示、更宽才缩（不放大）`),
    el("span", null, "· 边上的数字 = IntentEdgeV2.priority（同源内大者先求值）"),
    el("span", null, "· 虚线 = 目标意图不存在 / 被同源更高优先级的恒真边遮蔽"),
  )
  wrap.append(legend)
  return wrap
}

/* ══════════ 脚本台账的渲染面（契约 §5；纯函数在文件上半段的「脚本台账」块）══════════ */

/** 比率 → 百分比文本。`null` ⇒ **n/a**（契约 §3：E=0 时不是 0%） */
function scriptRateText(r) {
  return r == null ? "n/a" : `${(r * 100).toFixed(1)}%`
}

/** 单个脚本步（意图卡里的一行）：步序 · id · checkpoint chips · THEN · 策略 · 步级命中徽章 */
function renderScriptStep(fmt, node, st, { hits = null, thenMiss = null, layer = null, label = null } = {}) {
  const box = el("div", "script-step")
  box.dataset.step = String(st.idx)
  if (st.hasDiceGate) box.classList.add("has-dice-gate")

  const line = el("div", "script-step-line")
  line.append(el("span", "script-step-idx", `步 ${st.idx + 1}`))
  if (st.id) {
    const idc = el("code", "script-step-id", st.id)
    idc.title = "step.id：人读 + trace 标识，**不参与归因键**（归因键用步序 `intent:<意图 id>:script:<k>`）"
    line.append(idc)
  }
  line.append(el("span", "kw", "IF"))
  // checkpoint 条件 chips：复用契约 §5.1 的纯函数（骰闸单列一类配色，kind = "dice"）
  const chips = scriptStepChipsOf(st, { fmt })
  for (const c of chips) {
    const s = el("span", c.cls, c.text)
    s.title = c.title
    line.append(s)
  }
  line.append(el("span", "kw", "THEN"))
  const a = fmt.action(st.then)
  const act = actionNode(a)
  act.title = a.raw
  line.append(act)
  if (a.mods.length) line.append(el("span", "mod", a.mods.join(" · ")))
  const missChip = el("span", `chip script-policy script-policy-miss${st.onStepMiss === "fallback-to-rules" ? " is-fallback" : ""}`, `零命中→${scriptPolicyLabelCn(st.onStepMiss)}`)
  missChip.title = "on_step_miss：checkpoint 全真但 then 零命中时的行为（缺省 abort）"
  const cpfChip = el("span", `chip script-policy script-policy-cpf${st.onCheckpointFail === "fallback-to-rules" ? " is-fallback" : ""}`, `门槛未过→${scriptPolicyLabelCn(st.onCheckpointFail)}`)
  cpfChip.title = "on_checkpoint_fail：轮到此步时 checkpoint 不全真时的行为（缺省 abort）"
  line.append(missChip, cpfChip)
  // 步级命中徽章：**与规则卡同一套机制**（兼容分层 intent 键与无前缀 intent:<id>:script:<k>）
  const hb = hitBadge(hits, { scope: "script", priority: st.idx, intentId: node.id, layer, label }, thenMiss)
  if (hb) line.append(hb)
  box.append(line)
  if (st.reason) box.append(el("div", "script-step-reason", st.reason))
  return box
}

/**
 * ③a 脚本台账（契约 §5）。DOM 钩子：**`#script-ledger`** + class **`script-ledger`**。
 *
 * 两个数据源**互补**且各自可缺：
 *   - 静态面 = plan 的 `intents[].script`（总是可读，含骰闸/策略/`after_exhausted`）；
 *   - 实战账 = `tree.scriptLedger`（索引侧桥接产物，§2；含 entries/events/比率/逐步读数）。
 * 两者都没有 ⇒ 返回 null：**不渲染空章节**（老索引 / 无脚本的树优雅降级）。
 * 只有静态面时照常渲染，并在区首注明「实战事件账不可用（索引未接）」，不把缺数据显示成 0。
 */
function renderScriptLedgerSection(fmt, plan, tree, { hits = null } = {}) {
  const led = scriptLedgerOf(tree)
  const intents = Array.isArray(plan?.intents) ? plan.intents : []
  const staticList = []
  for (const it of intents) {
    const s = scriptOf(it)
    if (s) staticList.push({ id: String(it?.id ?? ""), intent: it, script: s })
  }
  const declared = led?.declared === true || staticList.length > 0
  if (!declared) return null

  const stepTotal = staticList.reduce((n, x) => n + x.script.steps.length, 0)
  const section = sec(
    "③a 脚本台账（option sequences · P1/P2）",
    led?.declared
      ? `${staticList.length} 个意图 / ${stepTotal} 步 · ${led.entries ?? 0} 个脚本决策点 · ${led.events ?? 0} 个事件 · 三个比率见口径图例`
      : `${staticList.length} 个意图 / ${stepTotal} 步（静态面）· 索引未接脚本台账，实战事件账不可用`,
    true,
  )
  section.id = "script-ledger"
  section.classList.add("script-ledger")
  section.dataset.section = "script-ledger"
  const body = section.__body

  // ── ① 口径图例（§3：写明分子分母）────────────────────────────────────
  const legend = el("div", "script-legend")
  legend.append(el("div", "script-legend-title", "口径（契约 §3，逐字复刻 REPORT.md §3 的表；唯一判据来源是 TS 侧，这里只显示）"))
  const legendRow = (name, formula, note) => {
    const r = el("div", "script-legend-row")
    r.append(el("span", "script-legend-name", name))
    r.append(el("code", "script-legend-formula", formula))
    r.append(el("span", "script-legend-note", note))
    return r
  }
  legend.append(
    legendRow("让位总量%", "(step_miss + cpf-frozen) / E", "脚本把决策点交回规则链的比例。checkpoint_fail 的 skip 策略**不计让位**（设计内滑动：payoff 闸没满 ⇒ 同拍滑到充能步）"),
    legendRow("推进量%", "(advance + restart) / E", "脚本真的消费了一步（advance），或走完末步后循环复位（restart）的比例"),
    legendRow("步零命中%", "step_miss / E", "轮到某步、门槛全真、但 then 在候选里零命中"),
    legendRow("E（分母）", "Σ|entry.script.events[]|", "决策点级事件数（trace 条目缺 events[] 时按单事件计 1）；**E = 0 ⇒ 三个比率都是 n/a，不是 0**"),
  )
  body.append(legend)

  // ── ② 事件词表 + 策略（中文标签；缺省 = abort）────────────────────────
  const vocab = el("div", "script-vocab")
  vocab.append(el("span", "kw", "事件"))
  for (const k of SCRIPT_EVENT_ORDER) {
    const c = el("span", `chip script-event script-event-${k}`, scriptEventLabelCn(k))
    c.title =
      k === "advance"
        ? "advance：本决策点消费了一个脚本步（游标推进，未越过末步）"
        : k === "restart"
          ? "restart（P2）：游标越过末步且 after_exhausted=restart ⇒ 游标归零重跑；与 exhausted **互斥**（同一拍只落一个）"
          : k === "step_miss"
            ? "step_miss：checkpoint 全真但 then 零命中（照常记 thenMiss）"
            : k === "checkpoint_fail"
              ? "checkpoint_fail：轮到此步时 checkpoint 不全真（**不**记 thenMiss）"
              : k === "abort"
                ? "abort：本次激活的脚本已作废，本决策点直接交回局部规则链"
                : "exhausted：游标越过末步且 after_exhausted=fallback-to-rules ⇒ 交回局部链"
    vocab.append(c)
  }
  vocab.append(el("span", "kw", "checkpoint_fail 的两个策略"))
  const pol = (k, hint) => {
    const c = el("span", `chip script-policy script-policy-${k}`, `${k} = ${scriptPolicyLabelCn(k)}`)
    c.title = hint
    vocab.append(c)
  }
  pol("fallback-to-rules", "游标**冻结**、本决策点交回局部规则链，下个决策点再从这里试 ⇒ 计入「让位总量」")
  pol("skip-step", "同拍滑到下一步（仅 on_checkpoint_fail）⇒ **不计让位**")
  vocab.append(el("span", "kw", "after_exhausted"))
  const afterChip = (v) => {
    const c = el("span", `chip script-after script-after-${v === "restart" ? "restart" : "fallback"}`, v === "restart" ? "restart = 循环复位（游标归零重跑）" : "fallback-to-rules（缺省）= 交回局部规则链")
    vocab.append(c)
  }
  afterChip("restart")
  afterChip("fallback-to-rules")
  body.append(vocab)

  if (!led?.declared) {
    // 为什么没有实战账：三种原因分开说（老索引 / 本树桥接失败 / 整条桥接没跑通）
    const mled = state?.manifest?.scriptLedger ?? null
    let why = "索引里没有 tree.scriptLedger（老索引 / 该树没有脚本面）"
    if (tree?.scriptLedgerError) why = `本树的台账桥接失败（tree.scriptLedgerError）：${tree.scriptLedgerError}`
    else if (mled && mled.ok === false) why = `索引侧脚本台账桥接未跑通（manifest.scriptLedger.ok=false${mled.error ? `：${mled.error}` : "（--no-ledger？）"}）`
    body.append(el("div", "muted script-note", `${why} ⇒ 下面只有静态步与静态告警；实战事件账（entries / events / 三个比率 / 逐步命中）显示为 n/a 而不是 0。`))
  }

  // ── ③ 树级汇总（来自 §2）────────────────────────────────────────────
  if (led?.declared) {
    const rates = scriptRatesOf(led)
    const tot = scriptEventTotalsOf(led)
    const row = el("div", "metric-row script-totals")
    const metric = (label, value, hint, cls = "") => {
      const item = el("span", `metric script-metric ${cls}`.trim())
      item.append(el("span", "m-label", label), el("b", "m-value", value))
      item.title = hint
      row.append(item)
    }
    metric("脚本决策点", String(led.entries ?? 0), "§2 的 entries：有 entry.script 的决策点数（全部意图求和）")
    metric("事件 E", String(led.events ?? 0), "§2 的 events：Σ|entry.script.events[]|（缺 events[] 的条目计 1）")
    metric("让位总量", scriptRateText(rates.yieldRate), "(step_miss + cpf-frozen) / E", "is-yield")
    metric("推进量", scriptRateText(rates.advanceRestartRate), "(advance + restart) / E", "is-advance")
    metric("步零命中", scriptRateText(rates.stepMissRate), "step_miss / E", "is-miss")
    metric("advance", String(tot.advance), "scriptEventV2 = advance")
    metric("restart", String(tot.restart), "P2 的循环复位事件（与 exhausted 互斥）", "is-restart")
    metric("step_miss", String(tot.stepMiss), "门槛全真但 then 零命中")
    metric("cpf-frozen", String(tot.checkpointFailFrozen), "checkpoint_fail 且 policy = fallback-to-rules（计入让位）")
    metric("cpf-skip", String(tot.checkpointFailSkip), "checkpoint_fail 且 policy = skip-step（不计让位）")
    metric("abort", String(tot.abort), "脚本作废（不进任何比率）")
    metric("exhausted", String(tot.exhausted), "脚本耗尽（不进任何比率）")
    body.append(row)
  }

  // ── ④ 逐意图行（§2 perIntent；缺 ledger 时用静态面成行）──────────────
  const columns = ["意图", "步", "耗尽后", "entries", "事件", "advance", "restart", "step_miss", "cpf-frozen", "cpf-skip", "abort", "exhausted", "让位%", "推进%", "步零%"]
  // 外层用既有 `.ov-wrap`（查看器的「可横向滚动的表格面板」惯例）：内容宽度天然超过
  // 视口，靠容器滚动收住——check-layout 的越界探针正是按 `.ov-wrap` 豁免这类区域的。
  const tableWrap = el("div", "ov-wrap script-table-wrap")
  const table = el("table", "script-table")
  const thead = el("thead")
  const hrow = el("tr")
  for (const c of columns) hrow.append(el("th", null, c))
  thead.append(hrow)
  table.append(thead)
  const tbody = el("tbody")

  const perIntentById = new Map((Array.isArray(led?.perIntent) ? led.perIntent : []).map((p) => [String(p?.id ?? ""), p]))
  const rowIds = [...new Set([...staticList.map((x) => x.id), ...perIntentById.keys()])]
  for (const id of rowIds) {
    const st = staticList.find((x) => x.id === id) ?? null
    const pi = perIntentById.get(id) ?? null
    const rates = pi ? scriptRatesOf(pi) : { yieldRate: null, advanceRestartRate: null, stepMissRate: null }
    const tot = scriptEventTotalsOf(pi ?? {})
    const tr = el("tr")
    const idCell = el("td", "script-intent-cell")
    const link = el("code", "intent-id", id)
    link.title = "跳到该意图卡"
    link.addEventListener("click", () => document.getElementById(`intent-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    idCell.append(link)
    const warned = scriptLedgerWarningsOf(st?.intent ?? { id }, led)
    for (const w of warned) idCell.append(el("span", `script-warn-chip ${w.level}`, w.code))
    tr.append(idCell)
    const after = st?.script.afterExhausted ?? pi?.afterExhausted ?? "fallback-to-rules"
    tr.append(el("td", null, st ? `${st.script.steps.length} 步` : `${pi?.steps ?? 0} 步`))
    tr.append(el("td", after === "restart" ? "is-restart" : null, after === "restart" ? "restart ↻" : "fallback"))
    const cells = [
      pi ? String(pi.entries ?? 0) : "n/a",
      pi ? String(pi.events ?? 0) : "n/a",
      pi ? String(tot.advance) : "n/a",
      pi ? String(tot.restart) : "n/a",
      pi ? String(tot.stepMiss) : "n/a",
      pi ? String(tot.checkpointFailFrozen) : "n/a",
      pi ? String(tot.checkpointFailSkip) : "n/a",
      pi ? String(tot.abort) : "n/a",
      pi ? String(tot.exhausted) : "n/a",
      pi ? scriptRateText(rates.yieldRate) : "n/a",
      pi ? scriptRateText(rates.advanceRestartRate) : "n/a",
      pi ? scriptRateText(rates.stepMissRate) : "n/a",
    ]
    for (const c of cells) tr.append(el("td", "num", c))
    tbody.append(tr)
  }
  table.append(tbody)
  tableWrap.append(table)
  body.append(tableWrap)

  // ── ⑤ 逐步命中行（§2 stepRows；覆盖全部声明步，零命中也列）────────────
  const stepCols = ["意图", "步", "id", "归因键", "命中", "then 零命中", "可用性", "预览过滤", "禁用", "约束", "恒真", "骰闸", "then 形态", "事件"]
  const det = el("details", "stats-details script-steps")
  det.open = staticList.length <= 3
  det.append(el("summary", null, `逐步命中（声明步全列：零命中也列；trace 里出现过但静态未声明的步序追加在后）`))
  const stTable = el("table", "script-table script-step-table")
  const stHead = el("thead")
  const shRow = el("tr")
  for (const c of stepCols) shRow.append(el("th", null, c))
  stHead.append(shRow)
  stTable.append(stHead)
  const stBody = el("tbody")
  let stepRowCount = 0
  const emitStepRows = (id, steps, pi) => {
    const rowByStep = new Map((Array.isArray(pi?.stepRows) ? pi.stepRows : []).map((r) => [Number(r?.step), r]))
    // 声明步全列（零命中也列）+ trace 里出现过但静态未声明的步序（id: null）追加在后
    const order = [...steps.map((s) => s.idx), ...[...rowByStep.keys()].filter((k) => !steps.some((s) => s.idx === k)).sort((a, b) => a - b)]
    for (const k of order) {
      const st = steps.find((s) => s.idx === k) ?? null
      const row = rowByStep.get(k) ?? null
      const ref = row?.ruleRef ?? scriptStepKey(id, k)
      const refHits = row?.hits ?? (hits ? hits[ref] : null)
      const tr = el("tr")
      tr.append(el("td", null, id))
      tr.append(el("td", "num", String(k + 1)))
      tr.append(el("td", null, st?.id ?? row?.id ?? "—"))
      const refCell = el("td")
      refCell.append(el("code", "refchip", ref))
      refCell.title = "归因键：rule-key.ts 的 formatRuleKey({scope:'script', priority: 步序, layer:'intent', intentId})"
      tr.append(refCell)
      const num = (v) => (v == null ? "—" : String(v))
      tr.append(el("td", "num", num(refHits)))
      tr.append(el("td", "num", num(row?.thenMiss)))
      tr.append(el("td", "num", num(row?.availability)))
      tr.append(el("td", "num", num(row?.previewFiltered)))
      tr.append(el("td", "num", num(row?.disabled)))
      tr.append(el("td", "num", num(row?.constraint)))
      const taut = row?.tautologicalCheckpoint ?? (st ? !st.checkpoint.length : false)
      tr.append(el("td", null, taut ? "恒真" : "—"))
      tr.append(el("td", null, (row?.hasDiceGate ?? st?.hasDiceGate) ? "骰闸" : "—"))
      const kind = row?.thenKind ?? (st?.then?.skill_type ? "skill_type" : st?.then?.skill_def_id != null ? "skill_def_id" : "other")
      const kindCell = el("td", kind === "skill_def_id" ? "is-pinned" : null, kind)
      kindCell.title = kind === "skill_def_id" ? "pin 了 skill_def_id（re-pinning 信号；骨架 v3 要求用 skill_type）" : "then 的指认方式"
      tr.append(kindCell)
      const evCell = el("td", "script-step-events", scriptStepEventTextOf(row?.events))
      evCell.title = row?.events
        ? `stepRows.events（契约 §2，camelCase 键）：${stableStringify(row.events)}`
        : "本步没有事件记录（索引未接脚本台账 / 该步从未被轮到）"
      tr.append(evCell)
      stBody.append(tr)
      stepRowCount += 1
    }
  }
  for (const x of staticList) emitStepRows(x.id, x.script.steps, perIntentById.get(x.id))
  // trace-only 意图（旧产物：静态没有 script 键，事件账里却有）——只列读数，静态列给 —
  for (const [id, pi] of perIntentById) if (!staticList.some((x) => x.id === id)) emitStepRows(id, [], pi)
  stTable.append(stBody)
  const stWrap = el("div", "ov-wrap script-table-wrap")
  if (stepRowCount) stWrap.append(stTable)
  else stWrap.append(el("div", "muted", "（无逐步读数：索引未接脚本台账，且该树没有 trace 条目）"))
  det.append(stWrap)
  body.append(det)

  // ── ⑥ 静态告警（§5：restartNoHorizon / pinnedSkillSteps / 骰闸步数 / 恒真）──
  const warnBox = el("div", "script-warnings")
  warnBox.append(el("span", "kw", "静态告警"))
  let any = false
  for (const x of staticList) {
    for (const w of scriptLedgerWarningsOf(x.intent, led)) {
      any = true
      const line = el("div", `script-warn ${w.level}`)
      line.append(el("span", `script-warn-chip ${w.level}`, w.code))
      line.append(el("span", null, w.text))
      warnBox.append(line)
    }
  }
  if (led?.declared) {
    const pinned = led.pinnedSkillSteps ?? 0
    const restartIntents = led.restartIntents ?? 0
    const diceSteps = led.diceGateSteps ?? 0
    const summary = el("div", "script-warn-summary")
    summary.append(
      el("span", `script-warn-chip ${diceSteps ? "info" : ""}`, `dice-gate ${diceSteps} 步`),
      el("span", `script-warn-chip ${restartIntents ? "info" : ""}`, `restart ${restartIntents} 意图`),
      el("span", `script-warn-chip ${pinned ? "warn" : ""}`, `pinned-skill ${pinned} 步`),
      el("span", `script-warn-chip ${(led.restartNoHorizon ?? []).length ? "warn" : ""}`, `restart-no-horizon ${(led.restartNoHorizon ?? []).length}`),
    )
    warnBox.append(summary)
    if (!any && !(led.restartNoHorizon ?? []).length && !pinned) warnBox.append(el("span", "muted", "（无静态告警）"))
  } else if (!any) {
    warnBox.append(el("span", "muted", "（无静态告警）"))
  }
  body.append(warnBox)
  return section
}

/** 单个意图卡：进（entry）/ 在（rules）/ 判定（windows）/ 出（edges） */

function renderIntentCard(fmt, mesh, node, { rank = null, delta = null, hits = null, thenMiss = null, layer = null, label = null } = {}) {
  const kindCls = node.kind ? ` kind-${INTENT_KIND_LIST.includes(node.kind) ? node.kind : "other"}` : ""
  const card = el("article", `intent-card${kindCls}`)
  card.id = `intent-${node.id}`
  card.dataset.text = `${node.id} ${node.label ?? ""} ${node.kind ?? ""}`.toLowerCase()

  const head = el("div", "intent-head")
  if (rank != null) head.append(el("span", "intent-rank", `#${rank}`))
  head.append(el("span", "intent-pri", `入口 ${node.entryPriority ?? "—"}`))
  head.append(kindBadge(node.kind))
  if (node.phaseClass) {
    const pb = el("span", `phase-badge phase-${node.phaseClass}`, PHASE_CLASS_CN[node.phaseClass] ?? node.phaseClass)
    pb.title = `V4 阶段类别：${PHASE_CLASS_CN[node.phaseClass] ?? node.phaseClass}`
    head.append(pb)
  }
  if (node.allowEarlyEndForInitiative) {
    const eb = el("span", "badge v4-tag", "提前结束抢先手")
    eb.title = "allowEarlyEndForInitiative=true：本意图允许在剩余少量骰时提前结束以抢下回合先手"
    head.append(eb)
  }
  head.append(el("code", "intent-id", node.id))
  if (node.label) head.append(el("span", "intent-label", node.label))
  if (mesh.shadowedIds.has(node.id)) head.append(el("span", "rbadge shadow", "被恒真入口遮蔽"))
  if (node.evidence) {
    head.append(el("span", "badge ev", `来源 ${evidenceText(node.evidence)}`))
  }
  if (delta) {
    const [text, cls] = CHANGE_LABEL[delta.kind] ?? [delta.kind, "chg"]
    head.append(el("span", `rbadge ${cls}`, text))
  }
  card.append(head)

  // ENTRY
  const entry = el("div", "intent-line")
  entry.append(el("span", "kw", "ENTRY"))
  if (!node.entryWhen.length) entry.append(el("span", "chip cat-process", "恒真（无条件）"))
  else for (const c of node.entryWhen) entry.append(chipFor(fmt, c))
  entry.append(el("span", "intent-hint", "任一入口条件全真即可激活；entry_priority 大者先仲裁"))
  card.append(entry)

  // SCRIPT（option sequences P1/P2）：脚本整体前置到该意图局部规则链**之前**
  // （script > 局部规则 > 相位/全局规则）。P1 计划不含 script 键 ⇒ 整段不渲染。
  if (node.script) {
    const box = el("div", "intent-script")
    const sh = el("div", "intent-line")
    sh.append(el("span", "kw", "SCRIPT"))
    const restart = node.script.afterExhausted === "restart"
    const ac = el("span", `chip script-after ${restart ? "is-restart" : "is-fallback"}`, restart ? "耗尽后：循环复位（游标归零重跑）" : "耗尽后：交回局部规则链（P1 行为）")
    ac.title =
      restart
        ? "after_exhausted = restart（P2）：全部步骤走完后游标归零重跑；trace 事件 = restart（与 exhausted 互斥）。horizon.max 是唯一的动作数硬顶"
        : "after_exhausted 缺省 = fallback-to-rules：全部步骤走完后交回该意图的局部规则链（= P1 逐字节行为）"
    sh.append(ac)
    const warned = scriptLedgerWarningsOf({ id: node.id, script: { steps: node.script.steps, after_exhausted: node.script.afterExhausted }, horizon: node.horizon }, null)
    for (const w of warned) {
      const c = el("span", `script-warn-chip ${w.level}`, w.code)
      c.title = w.text
      sh.append(c)
    }
    sh.append(el("span", "intent-hint", `${node.script.steps.length} 步 · 数组序 = 执行序（步**没有** priority）· 每步先 checkpoint 后 then`))
    box.append(sh)
    for (const st of node.script.steps) box.append(renderScriptStep(fmt, node, st, { hits, thenMiss, layer, label }))
    card.append(box)
  }

  // 局部规则链（与全局链同一 schema；D1=A 层内与全局规则一起按 priority 排序）
  const rulesBox = el("div", "intent-rules")
  const rh = el("div", "intent-line")
  rh.append(el("span", "kw", "RULES"), el("span", "intent-hint", `${node.rules.length} 条局部链 · 命中时与全局链按 priority 合并求值`))
  rulesBox.append(rh)
  if (!node.rules.length) rulesBox.append(el("div", "muted", "（无局部规则）"))
  else
    rulesBox.append(
      renderChain(fmt, node.rules, {
        match: delta?.match ?? null,
        baseRules: delta?.baseRules ?? null,
        shadowed: findShadowed(node.rules),
        layerTag: `意图 ${node.id}`,
        hits,
        thenMiss,
        hitKey: (rule) => ({ scope: "global", priority: rule?.priority, intentId: node.id, layer, label }),
      }),
    )
  card.append(rulesBox)

  if (node.handPolicy) {
    const hpWrap = el("div", "intent-line intent-handpolicy")
    hpWrap.append(el("span", "kw", "HAND POLICY"))
    const list = el("div", "v4-hp-list")
    for (const grp of ["protect", "preferDiscard", "latePlayMaxRound"]) {
      for (const spec of node.handPolicy[grp] ?? []) list.append(renderHandPolicyEntryRow(fmt, grp, spec))
    }
    hpWrap.append(list)
    card.append(hpWrap)
  }

  // 窗口判定 + 动作数闸
  const win = el("div", "intent-line")
  win.append(el("span", "kw", "WINDOW"))
  let anyWindow = false
  for (const key of ["successWhen", "failWhen", "interruptWhen"]) {
    const conds = node[key]
    if (!conds.length) continue
    anyWindow = true
    const [cn, mark] = WINDOW_CN[key.replace(/When$/, "_when")]
    win.append(el("span", `wkw wkw-${key}`, `${mark} ${cn}`))
    for (const c of conds) win.append(chipFor(fmt, c))
  }
  if (node.horizon) {
    anyWindow = true
    win.append(
      el(
        "span",
        "chip cat-process",
        `动作数闸 ${node.horizon.min ?? "—"}–${node.horizon.max ?? "—"}${node.horizon.max != null ? "（到 max 强制退出）" : ""}`,
      ),
    )
  }
  if (!anyWindow) win.append(el("span", "muted", "（无窗口判定与动作数闸：只靠出边离开）"))
  card.append(win)

  // 出边
  const exits = el("div", "intent-line")
  exits.append(el("span", "kw", "EXITS"))
  if (!node.edges.length) exits.append(el("span", "muted", "（无声明出边）"))
  for (const e of node.edges) {
    const chip = el("span", "chip edge-chip")
    chip.append(el("span", "edge-pri", String(e.priority ?? "—")))
    chip.append(el("span", "edge-arrow", "→"))
    const target = el("code", "intent-id", e.to)
    chip.append(target)
    const dangling = !mesh.byId.has(e.to)
    const shadowedBy = mesh.shadowedEdges.get(edgeKey(e))
    if (dangling) chip.classList.add("is-dangling")
    else if (shadowedBy) chip.classList.add("is-shadowed")
    if (e.condition.length) {
      chip.append(el("span", "edge-kw", "WHEN"))
      for (const c of e.condition) chip.append(chipFor(fmt, c))
    } else chip.append(el("span", "edge-kw", "恒真"))
    chip.title =
      `→ ${e.to} · priority ${e.priority ?? "—"}` +
      (dangling ? "\n⚠ 目标意图不存在（声明边未闭合）" : "") +
      (shadowedBy ? `\n⚠ 被同源更高优先级的 → ${shadowedBy.to}（priority ${shadowedBy.priority}）恒真遮蔽` : "")
    if (!dangling) chip.addEventListener("click", () => document.getElementById(`intent-${e.to}`)?.scrollIntoView({ block: "start", behavior: "smooth" }))
    exits.append(chip)
  }
  card.append(exits)
  return card
}

/** 诊断行：三类「没有被激活」必须分开说（不可达 ≠ 判定不了） */
function renderMeshDiagnostics(mesh) {
  const box = el("div", "mesh-diag")
  const mk = (cls, n, label, hint) => {
    const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
    b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
    b.title = hint
    return b
  }
  box.append(
    mk("add", mesh.effectiveEntries.length, "有效入口", "E_eff = 非恒真入口 ∪ {恒真族里 entry_priority 最高者}"),
    mk("del", mesh.shadowedEntries.length, "入口被遮蔽", "恒真族里除优先级最高者外都静态轮不到（校验 #4 应已拦下）"),
    mk("del", mesh.unreachableIntents.length, "机械不可达", "从 E_eff 沿全部声明边做可达闭包后仍到不了（过近似，零假阳性）"),
    mk("mod", mesh.danglingEdges.length, "边未闭合", "IntentEdgeV2.to 指向不存在的意图 id（schema 规则 #2 违规）"),
    mk("mod", mesh.shadowedEdges.size, "边被恒真遮蔽", "同源存在更高优先级的恒真边 ⇒ 该边永不求值"),
    mk("rsn", mesh.orphanIntents.length, "孤立意图", "无入边也无出边，且不是唯一意图"),
    mk("rsn", mesh.deadEnds.length, "无出口意图", "没有出边也没有任何窗口判定——可能是有意的终态"),
  )
  const note = el(
    "div",
    "muted diag-note",
    "判定边界（与 plan:mesh-stats 的 §6.2 同一口径）：只做两条机械规则——① 恒真入口遮蔽 ② 恒真边遮蔽 + 图论可达性。条件之间的蕴含/互斥一律不判定：判不了的边落 unknown，不得读作死边。",
  )
  box.append(note)
  for (const [label, list] of [
    ["不可达", mesh.unreachableIntents.map((n) => n.id)],
    ["孤立", mesh.orphanIntents.map((n) => n.id)],
    ["未闭合", mesh.danglingEdges.map((e) => `${e.from} → ${e.to}`)],
  ]) {
    if (!list.length) continue
    const line = el("div", "intent-line")
    line.append(el("span", "kw", label), el("span", null, list.join("、")))
    box.append(line)
  }
  if (mesh.v4Stage?.hasAny) {
    const sc = mesh.v4Stage.counts
    const earlyN = mesh.nodes.filter((n) => n.allowEarlyEndForInitiative).length
    const sLine = el("div", "intent-line mesh-v4-stage")
    sLine.append(
      el("span", "kw", "V4 阶段"),
      el("span", "phase-badge phase-opening", `开局 ${sc.opening}`),
      el("span", "phase-badge phase-convert", `转轴 ${sc.convert}`),
      el("span", "phase-badge phase-close", `收官 ${sc.close}`),
    )
    if (sc.unlabeled) sLine.append(el("span", "chip", `未标 ${sc.unlabeled}`))
    sLine.append(el("span", "chip", `跨阶段边 ${mesh.v4Stage.crossClassEdges}`))
    if (earlyN) sLine.append(el("span", "chip v4-tag", `抢先手结束 ${earlyN}`))
    if (mesh.v4Stage.missingClasses?.length) {
      sLine.append(el("span", "delta-item warn", `缺失阶段：${mesh.v4Stage.missingClasses.map((c) => PHASE_CLASS_SHORT[c] ?? c).join("/")}`))
    }
    box.append(sLine)
  }
  return box
}

/**
 * ③ 意图网（GamePlanV2 专用）。与 V1 的「③ 阶段闸」互斥：
 * 有 `intents` 就是 V2 形态，阶段闸在 V2 里仍可能存在（两者并存），故两节都渲染。
 */
function renderMeshSection(fmt, plan, { meshDelta = null, hits = null, thenMiss = null, layer = null, label = null } = {}) {
  const mesh = meshOf(plan)
  if (!mesh) return null
  const section = sec(
    "③ 意图网（intents · GamePlanV2）",
    `${mesh.nodes.length} 个意图 · ${mesh.edges.length} 条声明边 · ${mesh.ruleCount} 条局部规则 · 顺序无语义，一切由 entry_priority / 边 priority 决定`,
    true,
  )
  section.dataset.section = "mesh"
  const body = section.__body

  if (meshDelta) {
    const t = meshDelta.totals
    const box = el("div", "mesh-delta")
    const head = el("div", "change-head", `较上一代：${meshDelta.base ? `${meshDelta.base.nodes.length} 个意图 → ` : "无意图网 → "}${meshDelta.cur?.nodes.length ?? 0} 个意图`)
    box.append(head)
    const counts = el("div", "change-counts")
    const mk = (cls, n, label) => {
      const b = el("span", `ccount ${cls}${n === 0 ? " zero" : ""}`)
      b.append(el("b", null, String(n)), document.createTextNode(` ${label}`))
      return b
    }
    counts.append(
      mk("add", t.added, "新增意图"),
      mk("mod", t.changed, "改写意图"),
      mk("del", t.removed, "删除意图"),
      mk("rsn", t.same, "未变意图"),
      mk("chg", t.edgesAdded, "新增边"),
      mk("chg", t.edgesChanged, "改写边"),
      mk("del", t.edgesRemoved, "删除边"),
    )
    box.append(counts)
    if (t.added) {
      const line = el("div", "intent-line")
      line.append(el("span", "kw", "＋新增"), el("span", null, meshDelta.added.map((n) => `${n.id}${n.kind ? `(${INTENT_KIND_CN[n.kind] ?? n.kind})` : ""}`).join("、")))
      box.append(line)
    }
    if (t.removed) {
      const line = el("div", "intent-line")
      line.append(el("span", "kw", "−删除"), el("span", null, meshDelta.removed.map((n) => n.id).join("、")))
      box.append(line)
    }
    for (const c of meshDelta.changed) {
      const line = el("div", "intent-line mesh-delta-line")
      line.append(el("code", "intent-id", c.cur.id))
      for (const f of c.fields) {
        if (f.conds) line.append(el("span", "delta-item warn", `${f.key} 条件变化`))
        else if (f.key === "evidence") line.append(el("span", "delta-item", `evidence: ${evidenceText(f.from)} → ${evidenceText(f.to)}`))
        else if (f.key === "phaseClass") line.append(el("span", "delta-item warn", `阶段类别: ${PHASE_CLASS_CN[f.from] ?? f.from ?? "未标"} → ${PHASE_CLASS_CN[f.to] ?? f.to ?? "未标"}`))
        else if (f.key === "allowEarlyEndForInitiative") line.append(el("span", "delta-item warn", `提前结束抢先手: ${f.from ? "是" : "否"} → ${f.to ? "是" : "否"}`))
        else if (f.key === "handPolicy") line.append(el("span", "delta-item warn", "意图手牌策略变化"))
        else if (f.key === "horizon") {
          const hr = (h) => (h ? `${h.min ?? "—"}–${h.max ?? "—"}` : "无闸")
          line.append(el("span", "delta-item", `动作数闸: ${hr(f.from)} → ${hr(f.to)}`))
        } else line.append(el("span", "delta-item", `${f.key}: ${JSON.stringify(f.from)} → ${JSON.stringify(f.to)}`))
      }
      if (c.counts.changed) line.append(el("span", "delta-item warn", `局部规则 +${c.counts.added} ~${c.counts.modified} −${c.counts.removed}`))
      if (c.edgesAdded.length) line.append(el("span", "delta-item", `边 +${c.edgesAdded.map((e) => e.to).join("/")}`))
      if (c.edgesRemoved.length) line.append(el("span", "delta-item flag-off", `边 −${c.edgesRemoved.map((e) => e.to).join("/")}`))
      if (c.edgesChanged.length) line.append(el("span", "delta-item", `边改 ${c.edgesChanged.map((e) => e.to).join("/")}`))
      box.append(line)
    }
    body.append(box)
  }

  body.append(renderEntryStrip(fmt, mesh))
  body.append(renderMeshGraph(fmt, mesh))
  body.append(renderMeshDiagnostics(mesh))

  const deltaById = new Map((meshDelta?.changed ?? []).map((c) => [c.cur.id, c]))
  const statusById = new Map()
  for (const n of meshDelta?.added ?? []) statusById.set(n.id, { kind: "added" })
  for (const n of meshDelta?.removed ?? []) statusById.set(n.id, { kind: "removed" })
  for (const c of meshDelta?.changed ?? []) statusById.set(c.cur.id, { kind: "modified" })

  const cards = el("div", "intent-cards")
  mesh.entryOrder.forEach((node, i) => {
    cards.append(renderIntentCard(fmt, mesh, node, { rank: i + 1, delta: statusById.get(node.id) ?? null, hits, thenMiss, layer, label }))
  })
  // 上一代有、本代删掉的意图：列在最后，保留它的局部链供对照
  for (const dead of meshDelta?.removed ?? []) {
    const ghost = el("article", "intent-card is-removed")
    ghost.id = `intent-${dead.id}`
    const head = el("div", "intent-head")
    head.append(el("span", "rbadge del", "−删除"))
    head.append(kindBadge(dead.kind))
    head.append(el("code", "intent-id", dead.id))
    ghost.append(head)
    const line = el("div", "intent-line")
    line.append(el("span", "kw", "RULES"), el("span", "muted", `${dead.rules.length} 条局部规则（上一代）`))
    ghost.append(line)
    cards.append(ghost)
  }
  body.append(cards)
  return section
}

function renderOpening(fmt, plan) {
  const wrap = el("div")
  const o = plan.opening ?? {}

  const ca = el("div", "subblock")
  ca.append(el("h4", null, "出战角色", el("span", "tag", "首条 when 全真者生效")))
  if (!(o.chooseActive ?? []).length) ca.append(el("div", "muted", "（无规则）"))
  for (const r of o.chooseActive ?? []) {
    const row = el("div", "opening-row")
    for (const c of r.when ?? []) row.append(chipFor(fmt, c))
    if (!(r.when ?? []).length) row.append(el("span", "chip cat-process", "恒真"))
    row.append(el("span", "act switchActive", `出战 ${fmt.idName(r.characterDefId)}`))
    if (r.reason) row.append(el("span", "reason reason-inline", r.reason))
    ca.append(row)
  }
  wrap.append(ca)

  const mu = el("div", "subblock")
  mu.append(el("h4", null, "换牌", el("span", "tag", "when 全真才参与 · keep / toss 匹配手牌")))
  if (!(o.mulligan ?? []).length) mu.append(el("div", "muted", "（无规则）"))
  for (const r of o.mulligan ?? []) {
    const row = el("div", "opening-row")
    // P2-8：when 是可选闸（省略/[] = 恒真）——不画出来就等于把闸藏了
    const whens = Array.isArray(r.when) ? r.when : []
    if (whens.length) {
      row.append(el("span", "kw", "IF"))
      for (const c of whens) row.append(chipFor(fmt, c))
    }
    if (r.keep) {
      row.append(el("span", "keep", "保留"))
      row.append(cardSpecChip(fmt, r.keep))
    }
    if (r.toss) {
      row.append(el("span", "toss", "换掉"))
      row.append(cardSpecChip(fmt, r.toss))
    }
    if (!r.keep && !r.toss) row.append(el("span", "muted", "（无 keep/toss）"))
    if (r.reason) row.append(el("span", "reason reason-inline", r.reason))
    mu.append(row)
  }
  wrap.append(mu)

  const re = el("div", "subblock")
  re.append(el("h4", null, "重掷骰子", el("span", "tag", "首条 when 全真者生效")))
  if (!(o.reroll ?? []).length) re.append(el("div", "muted", "（无规则）"))
  for (const r of o.reroll ?? []) {
    const row = el("div", "opening-row")
    for (const c of r.when ?? []) row.append(chipFor(fmt, c))
    if (!(r.when ?? []).length) row.append(el("span", "chip cat-process", "恒真"))
    appendRerollSpecChips(fmt, row, r, { clickableIntent: true })
    if (r.reason) row.append(el("span", "reason reason-inline", r.reason))
    re.append(row)
  }
  wrap.append(re)

  // onDefeatChooseActive（V4）：阵亡换人专用策略；仅在声明了规则时渲染
  if ((plan.onDefeatChooseActive ?? []).length) {
    const dc = el("div", "subblock")
    dc.dataset.section = "defeat-choose-active"
    dc.append(el("h4", null, "阵亡补位选人", el("span", "tag", "V4 onDefeatChooseActive · 首条 when 全真者生效 · 未中则回落开局出战顺序")))
    for (const r of plan.onDefeatChooseActive) {
      const row = el("div", "opening-row")
      for (const c of r.when ?? []) row.append(chipFor(fmt, c))
      if (!(r.when ?? []).length) row.append(el("span", "chip cat-process", "恒真"))
      row.append(el("span", "act switchActive", `补位 ${fmt.idName(r.characterDefId)}`))
      if (r.reason) row.append(el("span", "reason reason-inline", r.reason))
      dc.append(row)
    }
    wrap.append(dc)
  }

  // selectCard（P2-9）：与 opening 三节同形（数组序求值、无 priority），但是 plan 顶层键。
  // 未命中任何规则 ⇒ 引擎代选第一候选，故这里是纯覆盖，缺省行为必须写清楚。
  const sc = el("div", "subblock")
  sc.dataset.section = "selectcard"
  sc.append(
    el("h4", null, "选牌", el("span", "tag", "selectCard RPC · 按数组序首条 when 全真者生效 · 全不中则引擎代选第一候选")),
  )
  if (!(plan.selectCard ?? []).length) sc.append(el("div", "muted", "（无规则：全部 selectCard 决策交引擎代选）"))
  for (const r of plan.selectCard ?? []) {
    const row = el("div", "opening-row")
    for (const c of r.when ?? []) row.append(chipFor(fmt, c))
    if (!(r.when ?? []).length) row.append(el("span", "chip cat-process", "恒真"))
    row.append(el("span", "act playCard", "选中"))
    row.append(chooseChip(fmt, r.choose))
    if (r.reason) row.append(el("span", "reason reason-inline", r.reason))
    sc.append(row)
  }
  wrap.append(sc)
  return wrap
}

function renderDeckPanel(fmt, label, code, shareId) {
  const box = el("div", "subblock")
  box.append(el("h4", null, label))
  const deck = code ? decodeDeck(code, shareId) : null
  if (!deck) {
    box.append(el("div", "muted", code ? `无法解码：${code}` : "（无牌组信息）"))
    return box
  }
  const chars = el("div", "deck")
  for (const c of deck.characters) chars.append(el("span", "cardchip char", fmt.idName(c)))
  box.append(chars)
  const cards = el("div", "deck")
  for (const [id, n] of countBy(deck.cards)) {
    const chip = el("span", "cardchip")
    chip.append(document.createTextNode(fmt.idName(id)))
    chip.append(el("span", "n", ` ×${n}`))
    chip.title = `${id} · ${fmt.idKind(id) ?? "?"}`
    cards.append(chip)
  }
  box.append(cards)
  return box
}

/** 侧栏/列表用的克隆覆盖率小徽章；无统计返回 null（调用方自行决定是否占位） */
function cloneBadgeNode(stats) {
  const b = cloneBadge(stats)
  if (!b) return null
  const n = el("span", `badge clone-badge ${b.level}`, b.text)
  n.title = `克隆家族覆盖 ${(b.rate * 100).toFixed(1)}%（阈值：≥${CLONE_COVERAGE_WARN * 100}% 黄 / ≥${CLONE_COVERAGE_BAD * 100}% 红）`
  return n
}

/**
 * ⑤ 冗余模式面板：六指标一行式摘要（0 值灰显）+ 代际 delta + 可展开的
 * 克隆家族 Top 5 / hoist 候选 / 全量产物链接。判据来自 pattern-stats.ts。
 */
/* ── ⑦ 环境随机段（chance · B7-a）───────────────────────────────────────────
   形状唯一来源 = `src/runtime/plan-oneshot/chance-node.ts`（ChanceNodeV1）。
   本节**只渲染结构**：概率是作者声明的精确模型读数，EV 是执行期读数（依赖当前公开
   状态与模型输入），页面不重算——算出来只会是错的。
   没有 `plan.chance` 的树整节不渲染（不占位、不报 0），与脚本台账同一约定。
   ───────────────────────────────────────────────────────────────────────── */
const CHANCE_KIND_CN = {
  chance: ["环境事件", "chance"],
  decision: ["候选择高", "decision"],
  leaf: ["收益端点", "leaf"],
}
const CHANCE_EVENT_CN = { diceRoll: "掷骰", draw: "抽牌", roundFirstMover: "回合首位玩家" }
const CHANCE_LEAF_CN = { terminal: "终局记分", engineFact: "引擎事实", llmPrior: "作者先验" }

/** 前端侧的 chance 结构计数（不依赖 manifest 的 tree.chanceSummary；老索引也能看） */
function chanceCountsOf(root) {
  const out = { nodes: 0, branches: 0, leaves: 0, events: [] }
  const seen = new Set()
  const events = new Set()
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 24) return
    if (typeof node.id === "string") {
      if (seen.has(node.id)) return
      seen.add(node.id)
    }
    out.nodes++
    if (node.kind === "chance") {
      if (typeof node.event?.kind === "string") events.add(node.event.kind)
      for (const b of Array.isArray(node.branches) ? node.branches : []) {
        out.branches++
        walk(b?.continuation, depth + 1)
      }
    } else if (node.kind === "decision") {
      for (const c of Array.isArray(node.candidates) ? node.candidates : []) walk(c?.continuation, depth + 1)
    } else if (node.kind === "leaf") {
      out.leaves++
    }
  }
  walk(root, 0)
  out.events = [...events].sort()
  return out
}

function renderChanceNode(fmt, node, parent, depth) {
  if (!node || typeof node !== "object") return
  const indent = Math.min(depth, 8) * 14
  const row = el("div", "subblock chance-node")
  row.style.marginLeft = `${indent}px`
  const [label, cls] = CHANCE_KIND_CN[node.kind] ?? [String(node.kind ?? "?"), "unknown"]
  const head = el("div", "opening-row")
  head.append(el("span", `chip cat-process chance-kind ${cls}`, label))
  if (node.id) head.append(el("span", "kw", node.id))
  if (node.kind === "chance" && node.event && typeof node.event === "object") {
    const ev = node.event
    head.append(el("span", "chip", `${CHANCE_EVENT_CN[ev.kind] ?? ev.kind ?? "—"} · ${ev.model ?? "?"} · v${ev.version ?? "?"}`))
    if (ev.targetDefId != null) head.append(el("span", "chip", `目标牌「${fmt.idName(ev.targetDefId)}」`))
    if (ev.drawCount != null) head.append(el("span", "chip", `一次抽 ${ev.drawCount} 张`))
  }
  if (node.kind === "decision") {
    head.append(el("span", "chip", `候选 ${(node.candidates ?? []).length}`))
    if ((node.tieOrder ?? []).length) head.append(el("span", "chip", `并列序 ${node.tieOrder.join(" > ")}`))
  }
  if (node.kind === "leaf" && node.leaf && typeof node.leaf === "object") {
    const lf = node.leaf
    head.append(el("span", "chip", CHANCE_LEAF_CN[lf.source] ?? String(lf.source ?? "—")))
    if (lf.source === "terminal" && lf.terminalScoring) {
      const ts = lf.terminalScoring
      head.append(el("span", "chip", `胜 ${ts.win ?? "—"} / 平 ${ts.draw ?? "—"} / 负 ${ts.loss ?? "—"}`))
    }
    if (lf.factName) head.append(el("span", "chip", `事实 ${lf.factName}`))
    if (typeof lf.prior === "number") head.append(el("span", "chip", `先验 ${lf.prior}`))
  }
  row.append(head)
  if ((node.when ?? []).length) {
    const w = el("div", "opening-row")
    w.append(el("span", "kw", "WHEN"))
    for (const c of node.when) w.append(chipFor(fmt, c))
    row.append(w)
  }
  parent.append(row)

  const childIndent = Math.min(depth, 8) * 14 + 14
  if (node.kind === "chance") {
    for (const b of Array.isArray(node.branches) ? node.branches : []) {
      if (!b || typeof b !== "object") continue
      const bh = el("div", "opening-row chance-branch-head")
      bh.style.marginLeft = `${childIndent}px`
      const p = Number(b.probability)
      bh.append(el("span", "chip cat-dice", Number.isFinite(p) ? `p = ${(p * 100).toFixed(2)}%` : "p = —"))
      if (b.id) bh.append(el("span", "kw", b.id))
      if (!Array.isArray(b.when) || !b.when.length) bh.append(el("span", "chip cat-process", "无条件（兜底）"))
      else for (const c of b.when) bh.append(chipFor(fmt, c))
      parent.append(bh)
      renderChanceNode(fmt, b.continuation, parent, depth + 1)
    }
  } else if (node.kind === "decision") {
    for (const c of Array.isArray(node.candidates) ? node.candidates : []) {
      if (!c || typeof c !== "object") continue
      const ch = el("div", "opening-row chance-branch-head")
      ch.style.marginLeft = `${childIndent}px`
      ch.append(el("span", "chip cat-process", `候选 ${c.id ?? "—"}`))
      parent.append(ch)
      renderChanceNode(fmt, c.continuation, parent, depth + 1)
    }
  }
}

/**
 * ⑦ 环境随机段（B7-a）。无 `plan.chance` ⇒ null（不渲染空章节）。
 */
function renderChanceSection(fmt, plan) {
  const root = plan?.chance
  if (!root || typeof root !== "object") return null
  const counts = chanceCountsOf(root)
  const section = sec(
    "⑦ 环境随机段（chance · B7-a）",
    `${counts.nodes} 个节点 · ${counts.branches} 条分支 · ${counts.leaves} 个叶子`
      + ` · 事件 ${counts.events.join(" / ") || "—"} · 只渲染结构，不重算 EV（期望值是执行期读数）`,
    true,
  )
  section.dataset.section = "chance"
  const body = section.__body
  const note = el(
    "div",
    "muted",
    "概率是作者声明的精确模型读数（掷骰按多项分布 / 抽牌按超几何 / 回合首位玩家按引擎事实），"
      + "页面不重新求值；分支条件用计划同一套封闭字段词表。",
  )
  body.append(note)
  const treeBox = el("div", "chance-tree")
  renderChanceNode(fmt, root, treeBox, 0)
  body.append(treeBox)
  return section
}

function renderRedundancy(tree, baseTree) {
  // 手动导入的树没有索引期统计（pattern-stats 由 build-manifest 跑）；整节不渲染，
  // 而不是显示「统计不可用」——那会把「没跑过索引」误读成「桥接失败」。
  if (tree.imported) return null
  const s = tree.stats
  const section = sec("⑤ 冗余模式（pattern-stats）", "判据唯一来源 src/runtime/plan-oneshot/pattern-stats.ts · 数字为 0 的项灰显", true)
  section.dataset.section = "redundancy"
  const body = section.__body
  if (!s) {
    body.append(el("div", "muted stats-note", tree.statsError ? `统计不可用：${tree.statsError}` : "统计不可用（索引可能由 --no-stats 生成，或桥接脚本失败）"))
    return section
  }

  const row = el("div", "metric-row")
  for (const m of statsMetrics(s)) {
    const item = el("span", `metric${m.zero ? " is-zero" : ""}`)
    item.append(el("span", "m-label", m.label))
    item.append(el("b", "m-value", m.text))
    row.append(item)
  }
  body.append(row)

  // 代际 delta：两代都有统计才算（验证压缩提示词是否生效的核心读数）
  if (baseTree?.stats) {
    const drow = el("div", "delta-row")
    drow.append(el("span", "delta-head", `较基准 ${baseTree.gen}`))
    let better = 0
    let worse = 0
    for (const d of statsDelta(baseTree.stats, s)) {
      if (d.direction === "better") better++
      else if (d.direction === "worse") worse++
      const item = el("span", `delta-item ${d.direction}`)
      item.append(el("span", "d-label", d.label))
      item.append(el("b", "d-value", d.text))
      item.title = d.direction === "better" ? "下降 = 冗余变少（好）" : d.direction === "worse" ? "上升 = 冗余变多（恶化）" : "与基准相同"
      drow.append(item)
    }
    if (better || worse) drow.append(el("span", "delta-sum", `${better} 项下降 / ${worse} 项上升`))
    body.append(drow)
  } else if (baseTree) {
    body.append(el("div", "muted stats-note", `基准代 ${baseTree.gen} 无可比统计，无法出 delta。`))
  }

  // 克隆家族 Top 5
  const fam = el("details", "stats-details")
  const famSum = el("summary")
  famSum.append(document.createTextNode(`克隆家族 Top ${s.cloneTop?.length ?? 0}（共 ${s.cloneFamilies} 家族 · 覆盖 ${s.cloneCoveredRules} 条 · 最大 ${s.cloneMaxSize}）`))
  fam.append(famSum)
  if (!(s.cloneTop ?? []).length) {
    fam.append(el("div", "muted", "（无 ≥2 成员的家族）"))
  } else {
    for (const f of s.cloneTop) {
      const line = el("div", "family")
      line.append(el("span", "f-size", `×${f.size}`))
      const refs = el("span", "f-refs")
      for (const r of f.ruleRefs) refs.append(el("span", "refchip", r))
      if (f.moreRefs) refs.append(el("span", "refchip more", `+${f.moreRefs}`))
      line.append(refs)
      line.append(el("span", "f-slots", `挖空槽位：${f.slots.join(", ") || "无"}`))
      fam.append(line)
    }
  }
  body.append(fam)

  // hoist 候选（跨全部阶段的逐字重复，保守判据）
  const hoist = el("details", "stats-details")
  const hSum = el("summary")
  hSum.append(document.createTextNode(`hoist 候选 ${s.crossScopeHoist}（出现在全部阶段且 when 逐字相同）`))
  hoist.append(hSum)
  if (!(s.hoistTop ?? []).length) hoist.append(el("div", "muted", "（无）"))
  else {
    for (const g of s.hoistTop) {
      const line = el("div", "family")
      const refs = el("span", "f-refs")
      for (const r of g) refs.append(el("span", "refchip", r))
      line.append(refs)
      hoist.append(line)
    }
    if (s.hoistMore > 0) hoist.append(el("div", "muted", `…另有 ${s.hoistMore} 组（全量见 pattern-stats.json）`))
  }
  body.append(hoist)

  const link = el("div", "stats-note muted")
  const a = el("a", "stats-link", "全量统计与 issues 文案 → pattern-stats.json")
  a.href = "./pattern-stats.json"
  a.target = "_blank"
  a.rel = "noopener"
  link.append(a)
  body.append(link)
  return section
}

function renderMeta(fmt, tree) {
  const s = tree.summary
  const meta = el("div", "meta")
  const add = (k, v) => {
    const d = el("div")
    d.append(el("span", "k", k), el("span", "v", String(v)))
    meta.append(d)
  }
  add("planId", s.planId ?? "—")
  add("parentPlanId", s.parentPlanId ?? "—（初代）")
  add("createdAt", s.createdAt ?? "—")
  add("author", s.author ?? "—")
  add("gameVersion", s.gameVersion ?? "—")
  add("对手", s.opponentKind === "known_deck" ? "已知牌组" : s.opponentKind === "mirror" ? "镜像" : "未知牌组")
  add(
    "采样",
    s.sampling
      ? `T=${s.sampling.temperature}${s.sampling.seed != null ? ` · seed=${s.sampling.seed}` : ""}${s.sampling.anchor ? " · anchor" : ""}${s.sampling.reasoningEffort ? ` · effort=${s.sampling.reasoningEffort}` : ""}`
      : "—",
  )
  // ── 落盘留痕（L1-4 强度闸放行 / ③ 弃牌自相残杀；都是 sampling 的增量可选键）──
  // **缺键 ⇒ 整行不渲染**（不是"无风险"、也不是"闸没跑"——旧产物根本没有这条通道）。
  const burn = discardBurnRiskOf(s.sampling)
  if (burn) {
    const d = el("div")
    d.append(el("span", "k warn-text", "弃牌留痕"), el("span", "v", burn.map((id) => `${fmt.idName(id)}(${id})`).join("、")))
    d.title = "sampling.discardBurnRisk：本树落盘时某条调和规则的选择器仍可能弃掉本树自己引用的牌（lint ⑨b 的点名牌，重试预算用尽后按现状落盘但留痕）"
    meta.append(d)
  }
  if (s.sampling?.adoptionNote != null) {
    const note = String(s.sampling.adoptionNote)
    const err = ADOPTION_NOTE_ERROR_RE.test(note)
    const d = el("div")
    d.append(el("span", `k ${err ? "bad-text" : "warn-text"}`, err ? "强度闸未跑成" : "放行留痕"), el("span", "v", note))
    d.title = err
      ? "sampling.adoptionNote 带 :error 后缀 = 该组闸**根本没测成**（如证据目录读不出对手牌表）——与「测了但不确定」机械可分辨，不得读作不确定性"
      : "sampling.adoptionNote：强度闸跑过但裁决 inconclusive ⇒ 放行但留痕（「测了但不确定」，不是「没测成」）"
    meta.append(d)
  }
  return meta
}

const V3_STAGE_CN = {
  author: "冷启动起草",
  "fast-patch": "快环 patch",
  "slow-rewrite": "慢环 rewrite",
  "pop-author": "种群起草",
  crossover: "杂交 crossover",
  mutate: "变异 mutate",
  "meta-inject": "ME 注入",
  "published-general": "发布 General",
  "singles-refresh": "Single 刷新",
}

const V3_METRIC_CN = {
  fixed_dealt_r1: "R1 造成伤害",
  fixed_hurt_r1: "R1 受到伤害",
  fixed_act_hp_end_r1: "R1 末出战 HP",
  fixed_dice_left_r1: "R1 末剩余骰",
  fixed_dice_usable_r1: "R1 末可用骰",
}

function statusBar(tree, baseSummary) {
  const s = tree.summary
  const bar = el("div", "tree-head")
  const mainRow = el("div", "tree-head-main")
  const badgeRow = el("div", "tree-head-badges")

  const title = el("div", "tree-title")
  title.append(document.createTextNode(`${layerLabel(tree.layer, tree.label, tree)} · `))
  const gen = el("span", null, tree.gen)
  title.append(gen, el("span", "path", tree.relPath))
  mainRow.append(title)

  mainRow.append(badge(tree.gen, "gen"))
  if (tree.v3) {
    const v3 = tree.v3
    if (v3.isPublished) {
      const pb = badge("★ 已发布", "v3-pub")
      pb.title = v3.publishedAs ? `最终发布组合（${v3.publishedAs}）` : "最终发布组合"
      mainRow.append(pb)
    }
    if (v3.armVersion === "v4") {
      const v4b = badge("V4", "v4-tag")
      v4b.title = "V4 管线臂（含 V4 阶段意图、阵亡补位、分桶重掷或手牌策略等特性）"
      mainRow.append(v4b)
    }
    const sb = badge(V3_STAGE_CN[v3.stageKind] ?? v3.stageKind, "v3-stage")
    const pipeTitle = v3.armVersion === "v4"
      ? (v3.pipeline === "population" ? "V4-Me 小种群" : "V4 单线双速")
      : (v3.pipeline === "population" ? "V3-Me 小种群" : "V3 单线双速")
    sb.title = `所属臂：${v3.arm} · 管线：${pipeTitle}`
    mainRow.append(sb)
    mainRow.append(badge(v3.toolMode === "tool" ? "Tool 沙盒" : "Mental 心算", v3.toolMode === "tool" ? "v3-tool" : ""))
    if (v3.gate?.decision) {
      const dec = v3.gate.decision
      const cls = dec === "adopt" ? "good" : dec === "reject" ? "bad" : "warn"
      const gb = badge(`闸 ${dec}${v3.gate.guard ? ` (${v3.gate.guard})` : ""}`, cls)
      if (v3.gate.reason) gb.title = v3.gate.reason
      mainRow.append(gb)
    }
    if (v3.heldout?.winRate != null) {
      const hb = badge(`H ${(v3.heldout.winRate * 100).toFixed(1)}% (${v3.heldout.wins}-${v3.heldout.losses}-${v3.heldout.draws})`, v3.heldout.winRate >= 0.6 ? "good" : v3.heldout.winRate >= 0.5 ? "" : "warn")
      hb.title = `后冻结 H 池：${v3.heldout.games} 局${v3.heldout.reused ? "（行为复用观测）" : "（首次观测）"}`
      mainRow.append(hb)
    }
  }
  // 「本代产出模型 ≠ r0 起草者」时必须点明，否则树正文里的 `author` 字段会与
  // 侧栏模型轴对不上：`plan.author` 是 **r0 起草者**（`plan:reflect` 原样沿用、从不改写），
  // 模型轴取的是**本代产出模型**（旁档 `harness.model`，见 README §2.4）。
  if (tree.authorModel && tree.model && tree.authorModel !== tree.model) {
    const ab = badge(`起草 ${tree.authorModel}`, "author-badge")
    ab.title =
      `本代产出模型：${tree.model}（侧栏模型轴取它，来源 = <out>.harness.json 的 model）\n`
      + `r0 起草者（树正文 plan.author）：${tree.authorModel}\n`
      + "plan:reflect 沿用基线的 author、不重写 ⇒ 两者不同表示本代由另一个模型修订"
    mainRow.append(ab)
  }
  // 形态徽章：V2 = 带意图网的 GamePlanV2；这是 mesh-v2-* 实验真正的对照组
  if (tree.form) {
    const fb = badge(`形态 ${tree.form}`, `form-badge form-${tree.form.toLowerCase()}`)
    fb.title =
      tree.form === "V2"
        ? "GamePlanV2：intents 意图网 + 全局规则链共同构成决策面"
        : "GamePlanV1：阶段闸 + 全局规则链（无意图网）"
    mainRow.append(fb)
  }

  const pushBadge = (node) => badgeRow.append(node)
  pushBadge(kvBadge("规则", s.counts.intentRules ? `${s.counts.rules} + 意图 ${s.counts.intentRules}` : s.counts.rules))
  pushBadge(kvBadge("条件", s.counts.conditions))
  if (s.counts.intents) pushBadge(kvBadge("意图", `${s.counts.intents}（+${s.counts.intentEdges} 边）`))
  pushBadge(kvBadge("阶段", `${s.counts.phases}（+${s.counts.phaseRules} 条）`))
  pushBadge(kvBadge("兜底", s.fallback ?? "—"))
  // 这棵树**自己的**牌组（不是单元的）：单元与牌组不是一对一，
  // candidates-ab-v40 的一个目录里就并排躺着三套牌，只看单元标签会张冠李戴
  const deckLabel = treeDeckLabel(tree)
  if (deckLabel) {
    const db = badge(`牌组 ${deckLabel}`)
    db.title =
      `本树自己的 deckCode 解出的牌组：${tree.ownDeckCode ?? tree.summary?.deckCode ?? "（无）"}` +
      `\n对手：${tree.opponentCharacters ? tree.opponentCharacters.map((c) => state.fmt.idName(c)).join("/") : "—"}`
    pushBadge(db)
  }
  const ev = evidenceOf(tree)
  if (ev) {
    const eb = badge(`${ev.wins}胜${ev.losses}负 · ${(ev.winRate * 100).toFixed(0)}%`, ev.winRate >= 0.5 ? "good" : "bad")
    eb.title = `${ev.runs.length} 个 run 目录 · ${ev.games} 局 · 平均 ${ev.avgRounds?.toFixed(2) ?? "—"} 轮 · 覆盖 ${(ev.avgCoverage * 100).toFixed(1)}% · 兜底 ${(ev.fallbackRate * 100).toFixed(1)}%`
    pushBadge(eb)
  }
  if (s.predictions.winRateEstimate != null) {
    pushBadge(badge(`自估胜率 ${(s.predictions.winRateEstimate * 100).toFixed(0)}%`))
    pushBadge(badge(`预期 ${s.predictions.expectedRounds} 轮 · 置信 ${s.predictions.confidence}`))
  }

  // 评分徽章：模型级 + 单元级
  const ds = state.data
  const rModel = ds?.ratings?.byModel?.[`${tree.model}@${tree.gen}`]
  if (rModel) {
    pushBadge(badge(`Elo ${rModel.mu.toFixed(0)} ±${rModel.phi.toFixed(0)} · ${rModel.wins}胜${rModel.losses}负${rModel.draws}平`, rModel.mu >= 1500 ? "good" : ""))
  }
  const rDeck = ds?.ratings?.byModelDeck?.[`${tree.model}@${tree.version}/${tree.unit}@${tree.gen}`]
  if (rDeck) pushBadge(badge(`本单元 Elo ${rDeck.mu.toFixed(0)} · ${rDeck.wins}胜${rDeck.losses}负${rDeck.draws}平`))

  if (baseSummary) {
    const d = s.counts.rules - baseSummary.counts.rules
    const sign = d > 0 ? `+${d}` : String(d)
    pushBadge(badge(`规则数较基准 ${sign}`, d > 0 ? "good" : d < 0 ? "bad" : ""))
    const dc = s.counts.conditions - baseSummary.counts.conditions
    pushBadge(badge(`条件数较基准 ${dc > 0 ? "+" : ""}${dc}`, dc > 0 ? "warn" : ""))
  }
  const cb = cloneBadgeNode(tree.stats)
  if (cb) pushBadge(cb)

  // ── L1 批次：顶层决策面段（values / budget）与加权 tie-break 的**静态面**徽章 ──
  // 计数来自 build 期摘要（counts.valuesKeys / budgetEntries / scoreWeights），
  // 三个都是"确定没有 = 0"，故 0 不画（与"缺数据"无关：老索引里根本没有这三个键）。
  if (s.counts?.valuesKeys) {
    const vb = badge(`价值表 ${s.counts.valuesKeys} 条`, "warn")
    vb.title = "GamePlanV1.values（L1-3/5）：声明式价值表。它本身不参与打分——只有规则的 then.scoreWeights.feature 显式声明 declared_value 权重时才进加权和"
    pushBadge(vb)
  }
  if (s.counts?.budgetEntries) {
    const bb = badge(`骰配额 ${s.counts.budgetEntries} 条`, "warn")
    bb.title = "budget.perTurn（L1-9）：数组序求值、首条 when 全真者生效；本回合净支付骰数达到 diceMax 时耗骰候选被硬滤除"
    pushBadge(bb)
  }
  if (s.counts?.scoreWeights) pushBadge(kvBadge("加权 tie-break", `${s.counts.scoreWeights} 条规则`))
  if (s.v4StageCoverage && (s.counts?.phaseClassIntents ?? 0) > 0) {
    const sc = s.v4StageCoverage
    const sb = badge(`V4 阶段 ${sc.opening}/${sc.convert}/${sc.close}`, "v4-tag")
    sb.title = `意图阶段覆盖：开局 ${sc.opening} · 转轴 ${sc.convert} · 收官 ${sc.close}${sc.unlabeled ? ` · 未标 ${sc.unlabeled}` : ""}`
    pushBadge(sb)
    if (s.counts?.earlyEndIntents) {
      pushBadge(badge(`抢先手结束 ${s.counts.earlyEndIntents}`, "v4-tag"))
    }
  }
  if (s.localSearch) {
    const ls = s.localSearch
    const lb = badge(
      ls.enabled ? `局部搜索 D${ls.maxDepth ?? "?"}·B${ls.beamWidth ?? "?"}` : "局部搜索（禁用）",
      ls.enabled ? "good" : "warn",
    )
    lb.title = `LocalSearchV1：triggers=${(ls.triggers ?? []).join(",") || "—"} · maxNodes=${ls.maxNodes ?? "—"} · overrideMargin=${ls.overrideMargin ?? "—"}${ls.includeOpponentReply ? " · 含对手回应" : ""}`
    pushBadge(lb)
  }
  if (s.counts?.defeatChooseActive) pushBadge(badge(`阵亡补位 ${s.counts.defeatChooseActive} 条`, "v4-tag"))
  if (s.counts?.handPolicyEntries) pushBadge(badge(`手牌策略 ${s.counts.handPolicyEntries} 项`, "v4-tag"))
  if (s.counts?.rerollBuckets) pushBadge(badge(`分桶重掷 ${s.counts.rerollBuckets} 条`, "v4-tag"))

  // ── L1 批次：落盘留痕（sampling 的两个增量可选键）与反思产物（按 basePlanId 挂回）──
  const burnIds = discardBurnRiskOf(s.sampling)
  if (burnIds) {
    const b = badge(`弃牌烧牌风险 ${burnIds.length} 张`, "bad")
    b.title = `sampling.discardBurnRisk = [${burnIds.join(", ")}]：落盘时某条调和规则的选择器仍可能弃掉本树自己引用的牌（lint ⑨b 点名，重试预算用尽 ⇒ 按现状落盘但留痕）`
    pushBadge(b)
  }
  const note = adoptionNoteOf(s.sampling)
  if (note) {
    const b = badge(note.error ? "强度闸未跑成" : "强度闸放行留痕", note.error ? "bad" : "warn")
    b.title = note.error
      ? `sampling.adoptionNote（带 :error ⇒ **根本没测成**，不是"测了但不确定"）：${note.note}`
      : `sampling.adoptionNote（测了但裁决 inconclusive ⇒ 放行留痕）：${note.note}`
    pushBadge(b)
  }
  const rs = tree.reflectionSummary
  if (rs) {
    const claims = rs.claims ?? {}
    const total = (claims.hit ?? 0) + (claims.miss ?? 0) + (claims.deferred ?? 0) + (claims.noTarget ?? 0)
    if (total > 0) {
      const cb2 = badge(`结果 claim ${claims.hit ?? 0}✓ ${claims.miss ?? 0}✗ ${(claims.deferred ?? 0) + (claims.noTarget ?? 0)}⏳`, claims.miss ? "bad" : claims.hit ? "good" : "warn")
      cb2.title = "resultClaims（replay-report 顶层）：挂 plan.winRate / plan.avgRounds 这类**结果指标**的 claim，由配对强度闸回填 hit/miss；deferred/no-target = 本轮没有可用读数，**不得读作失败**"
      pushBadge(cb2)
    }
    if (rs.gates) {
      const gb = badge(`强度闸 ×${rs.gates}`, rs.verdicts?.includes("rejected") ? "bad" : rs.verdicts?.includes("supported") ? "good" : "warn")
      gb.title = `<out>.strength-gate/<label>/ 的 gate-report 裁决：${(rs.verdicts ?? []).join("、") || "（无）"}；rounds 差见「①f 反思产物」`
      pushBadge(gb)
    }
    // 修订稿的弃牌留痕（sampling.discardBurnRisk 挂在**修订稿**上，本树自己的 sampling 里没有）
    if (rs.burnRisk) {
      const bb = badge(`修订稿弃牌烧牌风险 ${rs.burnRisk} 张`, "bad")
      bb.title = "本树的下一轮修订稿（replay-report / strength-gate 的 candidate）的 sampling.discardBurnRisk 非空：落盘时某条调和规则仍可能弃掉该树自己引用的牌（③）；明细见「①f 反思产物」"
      pushBadge(bb)
    }
  }

  // 脚本台账徽章（§5）：脚本步数 / restart / 让位总量%。**没有 tree.scriptLedger
  // （老索引、无脚本面的树）一个都不加**——缺数据不等于 0。
  const led = scriptLedgerOf(tree)
  if (tree?.scriptLedgerError) {
    const eb = badge("台账桥接失败", "bad")
    eb.title = `索引侧读取该树的脚本台账时报错（tree.scriptLedgerError）：${tree.scriptLedgerError}\n静态脚本步仍可在「③a 脚本台账」里看，实战读数不可用`
    pushBadge(eb)
  }
  // B7-a 环境随机段徽章：**没有 tree.chanceSummary 就不加**（老索引 / 无 chance 段的树）。
  if (tree?.chanceSummary) {
    const ch = tree.chanceSummary
    const cb2 = badge(`环境随机段 ${ch.nodes} 节点`, "warn")
    cb2.title = `B7-a plan.chance：环境事件 ${ch.chanceNodes ?? "—"} · 决策 ${ch.decisions ?? "—"} · 叶子 ${ch.leaves ?? "—"}`
      + ` · 分支 ${ch.branches ?? "—"} · 最大深度 ${ch.maxDepth ?? "—"}`
      + ` · 事件 ${(ch.events ?? []).join(" / ") || "—"} · 叶子来源 ${(ch.leafSources ?? []).join(" / ") || "—"}`
    pushBadge(cb2)
  }
  if (led?.declared) {
    pushBadge(kvBadge("脚本", `${led.steps ?? 0} 步/${led.intents ?? 0} 意图`))
    if (led.restartIntents) pushBadge(badge(`循环复位 ×${led.restartIntents}`, "warn"))
    if (led.diceGateSteps) pushBadge(badge(`骰闸 ${led.diceGateSteps} 步`))
    if (led.pinnedSkillSteps) pushBadge(badge(`pinned 技能 ${led.pinnedSkillSteps} 步`, "bad"))
    if ((led.restartNoHorizon ?? []).length) {
      const rb = badge(`restart 无动作数闸 ×${led.restartNoHorizon.length}`, "bad")
      rb.title = `validate #20d：after_exhausted="restart" 且 intent.horizon.max == null ⇒ 唯一的动作数硬顶缺位（${led.restartNoHorizon.join("、")}）`
      pushBadge(rb)
    }
    const rr = scriptRatesOf(led)
    if (rr.yieldRate != null) {
      const yb = badge(`让位总量 ${(rr.yieldRate * 100).toFixed(1)}%`, rr.yieldRate >= 0.6 ? "bad" : rr.yieldRate >= 0.4 ? "warn" : "good")
      yb.title = `(step_miss + cpf-frozen) / E = (${led.eventTotals?.stepMiss ?? 0} + ${led.eventTotals?.checkpointFailFrozen ?? 0}) / ${led.events ?? 0} —— 脚本把决策点交回规则链的比例（契约 §3）`
      pushBadge(yb)
    }
    if (rr.advanceRestartRate != null) {
      const ab = badge(`推进量 ${(rr.advanceRestartRate * 100).toFixed(1)}%`)
      ab.title = `(advance + restart) / E = (${led.eventTotals?.advance ?? 0} + ${led.eventTotals?.restart ?? 0}) / ${led.events ?? 0}（契约 §3）`
      pushBadge(ab)
    }
  }
  bar.append(mainRow, badgeRow)
  return bar
}

/**
 * ⑧ 实战证据（battles run 目录的 summary.json 聚合）。
 * 这是唯一「跑过才知道」的读数，和静态规则链互补：
 * 规则写得再漂亮，`perRuleHits` 里它是 0 就说明它在这场对局分布里从未被选中。
 */
function renderEvidencePanel(fmt, tree) {
  const e = evidenceOf(tree)
  const section = sec("①b 实战证据（battles run 归档）", e ? `${e.runs.length} 个 run · ${e.games} 局` : "该树未出现在任何 run 目录里", Boolean(e))
  const body = section.__body
  if (!e) {
    body.append(el("div", "muted", "没有跑到过这棵树（或该数据集的 battles/ 里没有 planId 对得上的 summary.json）。静态规则链与实战读数互补，缺一边不影响另一边的解读。"))
    return section
  }
  const row = el("div", "metric-row ev-metric-row")
  const metric = (label, value, hint) => {
    const item = el("span", "metric ev-metric")
    item.append(el("span", "m-label", label), el("b", "m-value", value))
    item.title = hint
    row.append(item)
  }
  metric("战绩", `${e.wins}胜 ${e.losses}负${e.draws ? ` ${e.draws}平` : ""}`, "该 planId 在全部 run 目录里的合计")
  metric("胜率", e.winRate == null ? "—" : `${(e.winRate * 100).toFixed(1)}%`, "wins / games")
  metric("局数", String(e.games), `${e.runs.length} 个 run 目录（同一 run 内同一 planId 只计一次）`)
  metric("平均轮数", e.avgRounds == null ? "—" : e.avgRounds.toFixed(2), "summary.avgRounds 的跨 run 均值")
  metric("覆盖率", e.avgCoverage == null ? "—" : `${(e.avgCoverage * 100).toFixed(1)}%`, "决策被规则链覆盖的比例（越低越依赖兜底）")
  metric("兜底率", e.fallbackRate == null ? "—" : `${(e.fallbackRate * 100).toFixed(1)}%`, "全部规则未命中、走 fallback 的比例")
  body.append(row)

  const hitKeys = Object.entries(e.perRuleHits ?? {}).sort((a, b) => b[1] - a[1])
  const missKeys = Object.entries(e.perRuleThenMiss ?? {}).sort((a, b) => b[1] - a[1])
  const det = el("details", "stats-details")
  det.open = true
  det.append(el("summary", null, `逐规则命中 Top ${Math.min(12, hitKeys.length)}（共 ${hitKeys.length} 个归因键命中；规则卡上也有各自的命中徽章）`))
  if (!hitKeys.length) det.append(el("div", "muted", "（无命中记录）"))
  for (const [k, v] of hitKeys.slice(0, 12)) {
    const line = el("div", "family")
    line.append(el("span", "f-size", `×${v}`))
    line.append(el("code", "refchip", k))
    det.append(line)
  }
  body.append(det)

  const miss = el("details", "stats-details")
  miss.append(el("summary", null, `thenMiss（规则被条件命中但动作没匹配上）Top ${Math.min(10, missKeys.length)}`))
  if (!missKeys.length) miss.append(el("div", "muted", "（无）"))
  for (const [k, v] of missKeys.slice(0, 10)) {
    const line = el("div", "family")
    line.append(el("span", "f-size warn", `×${v}`))
    line.append(el("code", "refchip", k))
    miss.append(line)
  }
  body.append(miss)

  const runs = el("div", "muted", `run 目录：${e.runs.join("、")}`)
  body.append(runs)
  return section
}

/* ────────────── 测量读数（protocol v3 家族：plan:arena / plan:gate / plan:select） ──────────────
   **尺度纪律（F10 勘误，2026-09-19）**：全库现存的 arena-report.json 都是勘误**前**的
   产物 —— `contrasts[].deltaWRpp` / `ci95` 是半尺度，且没有 `ci95Method`。
   故本文件**绝不裸显示**这两个存储字段：一律从 `deltaLogit` + `seLogit` 现算
   全尺度 `(2σ(Δθ)−1)·100` 与 logistic 反变换端点，并明确标注「legacy 半尺度（已重算）」。
   缺 `deltaLogit`（比勘误更早的形态）时才回落到存储值并加「legacy 半尺度（未重算）」警示。
   ───────────────────────────────────────────────────────────────────────── */

const logistic = (x) => 1 / (1 + Math.exp(-x))

/**
 * 一条 `contrasts[]` → 全尺度读数。
 * `corrected` = 存储的 pp/ci 与当前口径不同（即需要重算）；`ci` = logistic 端点（pp）。
 */
export function contrastReadingOf(c) {
  const d = typeof c?.deltaLogit === "number" && Number.isFinite(c.deltaLogit) ? c.deltaLogit : null
  const se = typeof c?.seLogit === "number" && Number.isFinite(c.seLogit) ? c.seLogit : null
  const post = c?.ci95Method === "logistic"
  if (d == null) {
    return { deltaLogit: null, seLogit: se, pp: c?.deltaWRppStored ?? null, ci: null, corrected: false, unknown: true, storedPp: c?.deltaWRppStored ?? null }
  }
  const pp = (2 * logistic(d) - 1) * 100
  const ci = se == null ? null : [(2 * logistic(d - 1.96 * se) - 1) * 100, (2 * logistic(d + 1.96 * se) - 1) * 100]
  return { deltaLogit: d, seLogit: se, pp, ci, corrected: !post, unknown: false, storedPp: c?.deltaWRppStored ?? null }
}

/** 全尺度 pp 的显示串 + 尺度警示 chip */
function ppText(x, digits = 1) {
  return x == null ? "n/a" : `${x > 0 ? "+" : ""}${x.toFixed(digits)}pp`
}

/**
 * ⑨ 测量读数（protocol v3 家族）。
 * 与 ①b 实战证据（旧 battles 批跑）的区别：这里全是**协议化测量器**的产物——
 * arena 给 BT 评级与可比区间、gate 给采纳裁决、select 给 best-of-K 排名。
 */
function renderReadingsPanel(fmt, tree) {
  const recs = Array.isArray(tree.readings) ? tree.readings : []
  const arenas = recs.filter((r) => r.report?.endsWith("arena-report.json"))
  const gates = recs.filter((r) => r.report?.endsWith("gate-report.json"))
  const selects = recs.filter((r) => r.report?.endsWith("select-report.json"))
  const subtitle = !recs.length
    ? "该树未参与任何 protocol v3 测量（arena / gate / select）"
    : [`${arenas.length} 个 arena`, `${gates.length} 个 gate`, `${selects.length} 个 select`].filter((s) => !s.startsWith("0 个")).join(" · ")
  const section = sec("①d 测量读数（protocol v3）", subtitle, Boolean(recs.length))
  section.dataset.section = "readings"
  const body = section.__body
  if (!recs.length) {
    body.append(
      el("div", "muted", "本树没有出现在任何 arena-report.json / gate-report.json / select-report.json 里。这些报告与树是两份独立 JSON，唯一机械联系是 planId（内容 hash）——树改了、报告没重跑，就会对不上。"),
    )
    return section
  }

  // ── arena：BT 评级 + 逐配对对比 ──
  for (const a of arenas) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode("竞技场（plan:arena）"), el("span", "tag", a.report))
    box.append(h)
    const meta = el("div", "opening-row")
    meta.append(el("span", "chip cat-process", `候选标签 ${a.label ?? "—"}`))
    if (a.bt) {
      const seTxt = a.bt.se == null ? "n/a（不可识别）" : `±${a.bt.se.toFixed(3)}`
      meta.append(el("span", "chip cat-board", `BT θ ${a.bt.theta == null ? "n/a" : a.bt.theta.toFixed(3)} ${seTxt}`))
      if (a.bt.elo != null) meta.append(el("span", "chip cat-board", `Elo ${a.bt.elo.toFixed(0)}`))
      if (a.bt.unrateable) meta.append(el("span", "rbadge warn", "不可评级（不连通/零局数）"))
      if (a.bt.converged === false) meta.append(el("span", "rbadge warn", "BT 未收敛"))
    }
    meta.append(el("span", "chip cat-hand", `节点胜率 ${a.winRate == null ? "n/a" : `${(a.winRate * 100).toFixed(1)}%`}`))
    if (a.games != null) meta.append(el("span", "chip cat-process", `${a.games} 局 / ${a.slots ?? "—"} 槽`))
    if (a.drawShare != null) meta.append(el("span", "chip cat-process", `平局 ${(a.drawShare * 100).toFixed(1)}%`))
    if (a.stallShare) meta.append(el("span", "rbadge warn", `stall ${(a.stallShare * 100).toFixed(0)}%`))
    box.append(meta)

    for (const c of a.contrasts ?? []) {
      const r = contrastReadingOf(c)
      const line = el("div", "opening-row")
      // contrast 的 deltaLogit 是 `θ_a − θ_b`：本树在 a 侧时符号照原样，
      // 在 b 侧时必须取负（否则会读成「我这棵更强」——方向反了）。
      const onA = c.a === a.label
      const sign = onA ? 1 : -1
      const other = onA ? c.b : c.a
      const pp = r.pp == null ? null : sign * r.pp
      const ci = r.ci == null ? null : onA ? r.ci : [-r.ci[1], -r.ci[0]]
      line.append(el("span", "kw", `${onA ? "vs" : "被 vs"} ${other}`))
      line.append(el("span", "chip cat-dice", `ΔWR ${ppText(pp)}`))
      if (ci) line.append(el("span", "chip cat-board", `95% CI [${ci[0].toFixed(1)}, ${ci[1].toFixed(1)}]pp`))
      const mde = c.resolvability?.mde80Pp
      if (mde != null) {
        const chip = el("span", `chip ${mde <= 20 ? "cat-process" : "cat-threat"}`, `MDE80 ${mde.toFixed(1)}pp`)
        chip.title = "可分辨下限（logit 尺度 2.8016·se 反变换）。分辨 15–20pp 需 MDE80 ≤ 20pp，即 n ≥ 176/方向"
        line.append(chip)
      }
      if (typeof c.resolvability?.power15pp === "number") line.append(el("span", "chip cat-process", `功效@15pp ${(c.resolvability.power15pp * 100).toFixed(0)}%`))
      if (r.corrected) {
        const chip = el("span", "rbadge warn", "legacy 半尺度（已重算）")
        chip.title = `该报告产出时还没有 ci95Method（F10 勘误前）：存储 deltaWRpp=${r.storedPp ?? "—"}、ci95=${JSON.stringify(c.ci95Stored ?? null)} 是半尺度，本页显示的是按 deltaLogit/seLogit 现算的全尺度值`
        line.append(chip)
      } else if (r.unknown) {
        const chip = el("span", "rbadge bad", "legacy 半尺度（未重算：无 deltaLogit）")
        chip.title = "该报告连 deltaLogit 都没有，无法重算；下面显示的是存储值，读作半尺度"
        line.append(chip)
      }
      if (c.uninformative) line.append(el("span", "rbadge warn", "不可分辨"))
      box.append(line)
    }

    if (a.pairs?.length) {
      const det = el("details", "stats-details")
      det.append(el("summary", null, `逐配对读数（${a.pairs.length} 个对手）`))
      for (const p of a.pairs) {
        const line = el("div", "family")
        line.append(el("span", "f-size", `${p.a} vs ${p.b}`))
        line.append(el("span", "muted", `${p.slots ?? "—"} 槽 · decisive ${p.decisive ?? "—"} · ΔWR ${p.deltaWR == null ? "n/a（无决胜局，不得读作 0）" : `${(p.deltaWR * 100).toFixed(1)}pp`} · 平局 ${p.drawRate == null ? "—" : `${(p.drawRate * 100).toFixed(1)}%`}`))
        if (p.stall) line.append(el("span", "rbadge warn", `stall（${(p.stallReasons ?? []).join("/")}）`))
        det.append(line)
      }
      box.append(det)
    }
    body.append(box)
  }

  // ── gate：配对胜率闸（**采纳决策读 adoptionBlocked，不是 verdict**）──
  for (const g of gates) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode("配对胜率闸（plan:gate）"), el("span", "tag", `${g.report} · ${g.side ?? "?"} 侧`))
    box.append(h)
    const line = el("div", "opening-row")
    const vCls = g.verdict === "adopt" ? "good" : g.verdict === "reject" ? "bad" : "warn"
    line.append(el("span", `rbadge ${vCls}`, `裁决 ${g.verdict ?? "—"}`))
    const blocked = g.adoptionBlocked
    const bc = el("span", `rbadge ${blocked ? "bad" : "good"}`, blocked ? "采纳被阻止" : "采纳放行")
    bc.title = "采纳决策读 adoptionBlocked：reject / no-op / 守卫 inconclusive 阻止；普通 inconclusive 放行但留痕（adoptionNote）"
    line.append(bc)
    if (g.adoptionNote) line.append(el("span", "chip cat-threat", g.adoptionNote))
    if (g.verdictGuard) line.append(el("span", "chip cat-process", `守卫 ${g.verdictGuard}`))
    if (g.n != null) line.append(el("span", "chip cat-process", `n=${g.n} 对`))
    line.append(el("span", "chip cat-dice", `0.5 记分 Δ ${ppText(g.meanDiffPp)}`))
    // 主口径 pp = 0.5 记分制胜率差（equivDeltaWrPp = 2×）——两个尺度都要标出来
    if (g.equivDeltaWrPp != null) {
      const c = el("span", "chip cat-board", `ΔWR 口径 ${ppText(g.equivDeltaWrPp)}`)
      c.title = "equivDeltaWrPp = 2 × meanDiffPp：把 0.5 记分制胜率差换算到 ΔWR=(W−L)/(W+L) 尺度"
      line.append(c)
    }
    if (g.ci) line.append(el("span", "chip cat-board", `bootstrap 95% CI [${(g.ci.lower * 100).toFixed(1)}, ${(g.ci.upper * 100).toFixed(1)}]pp`))
    if (g.mde80Pp != null) line.append(el("span", `chip ${g.mde80Pp <= 20 ? "cat-process" : "cat-threat"}`, `MDE80 ${g.mde80Pp.toFixed(1)}pp`))
    if (g.sign) line.append(el("span", "muted", `改好 ${g.sign.revisedBetter ?? "—"} / 改差 ${g.sign.baseBetter ?? "—"} / 平 ${g.sign.ties ?? "—"}`))
    if (g.gameVersion) line.append(el("span", "chip cat-process", g.gameVersion))
    box.append(line)
    if (g.verdictReason) box.append(el("div", "reason reason-inline", g.verdictReason))
    for (const w of g.warnings ?? []) box.append(el("div", "muted", String(w)))
    body.append(box)
  }

  // ── select：best-of-K 选择器排名 ──
  for (const s of selects) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode("best-of-K 选择器（plan:select）"), el("span", "tag", `${s.report} · ${s.id ?? "?"}`))
    box.append(h)
    const line = el("div", "opening-row")
    if (s.selected) line.append(el("span", "rbadge good", "被选中"))
    if (s.rank != null) line.append(el("span", "chip cat-board", `排名 #${s.rank}`))
    // noopShare 的 null 与 0 必须分开：null = 没测出来，不是「零收益率为 0」
    const noop = s.noopShare == null ? "n/a（未测出，不得读作 0%）" : `${(s.noopShare * 100).toFixed(1)}%`
    line.append(el("span", "chip cat-threat", `零收益率 ${noop}`))
    line.append(el("span", "chip cat-hand", `胜率 ${s.winRate == null ? "n/a" : `${(s.winRate * 100).toFixed(1)}%`}`))
    if (s.casts != null) line.append(el("span", "chip cat-process", `${s.casts} 次施放`))
    if (s.measurable === false) line.append(el("span", "rbadge warn", "不可测量"))
    if (s.primaryBand != null) line.append(el("span", "chip cat-process", `容忍带 ${s.primaryBand}`))
    box.append(line)
    if (s.reason) box.append(el("div", "reason reason-inline", s.reason))
    for (const w of s.warnings ?? []) box.append(el("div", "muted", String(w)))
    body.append(box)
  }
  return section
}

/** 锚点断言的 status/legs/basis 三组小徽章 */
function anchorStatusChip(status) {
  const cls = status === "ok" ? "good" : status === "issue" ? "bad" : "warn"
  return el("span", `rbadge ${cls}`, ANCHOR_STATUS_CN[status] ?? status ?? "—")
}

/* ══════════════ L1 批次（2026-10-09/10）：对局读数 ①e 与反思产物 ①f ══════════════
   数据来源 = `output/_viewer/batch-readings.json`（build 期产出、按 planId 挂回）。
   **无面不渲染**：整棵 `byPlanId[id]` 缺 `runReading` / `reflection` ⇒ 对应整节返回 null，
   不占位、不报 0（老产物没有这两族通道，与「跑过但读到 0」是两回事）。
   刻度纪律：`trace` 是**取样**（`sampled` / `games` 两个数一起画出来），
   `deferred` / `no-target` 的 claim 不得读作失败，`reading = null` 不得读作 miss。 */

/** 一个 trace 条目录像的键覆盖格（读数行） */
function traceCoverageRows(fmt, t) {
  const rows = []
  const push = (label, value, hint) => rows.push({ label, value, hint })
  if (t.budget?.key) {
    const b = t.budget
    push("条目 budget 键", `${b.key} 条（闸生效 ${b.hit} · 未生效 ${b.miss}）`, "trace 条目 budget:{spent,max,entry,hit,filtered?}——配额闸读数")
    push("预算滤除候选", `${b.filtered} 张 / ${b.filteredRuns} 次（单次最大 ${b.maxSpent} 骰已花）`, "filtered = 被 budget 硬滤掉的候选数")
  } else push("条目 budget 键", "无", "本批 trace 没有配额闸读数（计划未声明 budget / 闸从未生效）")
  if (t.diceSpent?.key) {
    const d = t.diceSpent
    push("chosen.diceSpent", `${d.key} 条（0 支出 ${d.zero} · 正支出 ${d.positive} · 均值 ${(d.sum / d.key).toFixed(2)} · 上限 ${d.max}）`, "净支出（调和记 0）；含 0 是真实读数，不是缺数据")
    push("diceSpentReset", `${d.reset} 条`, "回合切换把计数清零的条目数（回合作用域的直接证据）")
  } else push("chosen.diceSpent", "无", "trace 没有净支出键")
  push("chosen.scoreBreakdown", t.scoreBreakdown?.key ? `${t.scoreBreakdown.key} 条` : "无", "加权 tie-break 的分数分解；只有声明了 then.scoreWeights 的计划才有")
  const th = t.threat ?? {}
  const thKeys = ["maxDamageWithinActions1", "maxDamageWithinActions2", "maxDamageWithinActions3", "lethalPPost", "burstPPost"].filter((k) => th[k]).map((k) => `${k.replace("maxDamageWithinActions", "N=")} ×${th[k]}`)
  push("条目 threat 新键", thKeys.length ? thKeys.join(" · ") : "无", "L1-8 多步威胁上界与后验融合腿（lethalPPost / burstPPost）")
  push("条目 thenMissBudget", t.thenMissBudget?.entries ? `${t.thenMissBudget.entries} 条（合计 ${t.thenMissBudget.keys} 个归因键 · 单条最多 ${t.thenMissBudget.keysMax}）` : "无", "被 budget 闸滤掉的**正交**归因：与 thenMiss 分开读，前者是闸、后者是动作面")
  const st = t.summaryThenMissBudget
  push(
    "summary.perRuleThenMissBudget",
    st?.games ? `${st.games} 局 · 合计 ${st.keys} 次（${Object.keys(st.perRule).length} 个规则键）` : "无",
    "trace 自带 summary 的**整局**口径表（覆盖该局全部决策点，比抽样出来的条目级计数可信）；两栏都给，便于对读",
  )
  if (t.localSearch?.entries) {
    const ls = t.localSearch
    const avgNodes = ls.ran ? (ls.nodesSum / ls.ran).toFixed(1) : "0"
    const avgMs = ls.ran ? (ls.msSum / ls.ran).toFixed(1) : "0"
    push(
      "localSearch",
      `运行 ${ls.ran}/${ls.entries} 条 · 改写 ${ls.overridden} · 弃权 ${ls.abstain}（均值 ${avgNodes} 节点 · ${avgMs}ms）`,
      "LocalSearchV1 在行动阶段 action RPC 上的运行时触发、改写与弃权统计",
    )
  }
  if (t.tacticalSolver?.entries) {
    const ts = t.tacticalSolver
    const decStr = Object.entries(ts.byDecision ?? {}).map(([k, v]) => `${k}:${v}`).join(" ")
    push(
      "tacticalSolver",
      `${ts.entries} 条（拦截 ${ts.guardsBlocked} · 放行 ${ts.guardsAllowed}${decStr ? ` · ${decStr}` : ""}）`,
      "V4 战术求解/防护闸读数",
    )
  }
  if (t.defeatReplacement?.entries) {
    const dr = t.defeatReplacement
    const srcStr = Object.entries(dr.bySource ?? {}).map(([k, v]) => `${DEFEAT_SOURCE_CN[k] ?? k}:${v}`).join(" / ")
    push("defeatReplacement", `${dr.entries} 次${srcStr ? `（${srcStr}）` : ""}`, "chooseActive 阵亡补位触发来源统计")
  }
  if (t.diceGuard?.entries) {
    const dg = t.diceGuard
    push("diceGuard", `${dg.entries} 条（拦截 ${dg.blocked} · 放行 ${dg.allowed} · 弃权 ${dg.abstain}）`, "V4 骰子防护闸读数")
  }
  if (t.endPhaseSnapshot?.entries) {
    const ep = t.endPhaseSnapshot
    push("endPhaseSnapshot", `${ep.entries} 条（推演 ${ep.projected}）`, "End Phase 推演快照覆盖数")
  }
  return rows
}

function renderRunReadingPanel(fmt, tree) {
  const rec = batchReadingsOf(tree)?.runReading
  if (!Array.isArray(rec) || !rec.length) return null
  const section = sec(
    "①e 对局读数（run summary · trace 条目录像）",
    `${rec.length} 个 run · seatPairs / perSeat / perRuleThenMissBudget / trace 键覆盖`,
    false,
  )
  section.dataset.section = "runreadings"
  const body = section.__body
  body.append(
    el(
      "div",
      "muted plan-note",
      "与 ①b 的分工：①b 是**逐规则命中/落空**的聚合表，本节的 run 级读数回答「赛位对称性、被预算闸滤掉了什么、本回合花了多少骰」；trace 是**取样**（sampled / games 一并标出），不是全量。",
    ),
  )

  for (const r of rec) {
    const box = el("div", "reading-run")
    const head = el("div", "reading-run-head")
    head.append(el("span", "chip cat-process", `${r.games ?? "—"} 局`))
    head.append(el("span", "chip cat-process", `${r.wins ?? 0}胜 ${r.losses ?? 0}负${r.draws ? ` ${r.draws}平` : ""}`))
    if (r.winRate != null) head.append(el("span", "chip cat-process", `胜率 ${(r.winRate * 100).toFixed(1)}%`))
    if (r.avgRounds != null) head.append(el("span", "chip cat-process", `平均 ${r.avgRounds.toFixed(2)} 轮`))
    if (r.avgCoverage != null) head.append(el("span", "chip cat-process", `覆盖 ${(r.avgCoverage * 100).toFixed(1)}%`))
    if (r.fallbackRate != null) head.append(el("span", "chip cat-process", `兜底 ${(r.fallbackRate * 100).toFixed(1)}%`))
    // ④ 赛位对称性：seatPairs = 同一 seed 两侧各跑一局（消除先手优势）
    if (r.seatPairs) {
      const sb = el("span", "chip cat-threat", "seatPairs 已配对")
      sb.title = "alternateFirstPlayer：同一 seed 两侧各跑一局，故逐侧战绩可对读（未配对时两侧局数不等，逐侧读数不可比）"
      head.append(sb)
    }
    head.append(el("span", "run-path", `${tree.dataset ?? ""}/${r.dirRel ?? r.rel ?? ""}`))
    box.append(head)

    if (r.perSeat) {
      const row = el("div", "reading-row")
      row.append(el("span", "kw", "逐侧"))
      for (const side of ["side0", "side1"]) {
        const s = r.perSeat[side]
        if (!s) continue
        const chip = el("span", "chip cat-opponent", `${side}：${s.games ?? 0} 局 · ${s.wins ?? 0}胜 ${s.losses ?? 0}负${s.draws ? ` ${s.draws}平` : ""}`)
        chip.title = `${side} 的战绩（summary.perSeat）；seatPairs=true 时两侧局数相等才可对读`
        row.append(chip)
      }
      box.append(row)
    }

    if (r.perRuleThenMissBudget) {
      const keys = Object.entries(r.perRuleThenMissBudget).sort((a, b) => b[1] - a[1])
      const det = el("details", "stats-details")
      det.append(el("summary", null, `perRuleThenMissBudget（被预算闸滤掉的正交归因）Top ${Math.min(12, keys.length)} / 共 ${keys.length} 个键`))
      for (const [k, v] of keys.slice(0, 12)) {
        const line = el("div", "family")
        line.append(el("span", "f-size warn", `×${v}`))
        line.append(el("code", "refchip", k))
        det.append(line)
      }
      box.append(det)
    }

    const t = r.trace
    if (t) {
      const th = el("h4")
      th.append(document.createTextNode("trace 条目录像"), el("span", "tag", `取样 ${t.sampled}/${t.games} 局 · ${t.entries} 个决策点`))
      box.append(th)
      const grid = el("div", "reading-grid")
      for (const row of traceCoverageRows(fmt, t)) {
        const cell = el("div", "reading-cell")
        cell.append(el("span", "rc-label", row.label), el("span", "rc-value", row.value))
        if (row.hint) cell.title = row.hint
        grid.append(cell)
      }
      box.append(grid)
      const st = t.summaryThenMissBudget
      if (st?.games && Object.keys(st.perRule).length) {
        const keys = Object.entries(st.perRule).sort((a, b) => b[1] - a[1])
        const det = el("details", "stats-details")
        det.append(el("summary", null, `summary.perRuleThenMissBudget（整局口径 · 被预算闸滤掉的正交归因）Top ${Math.min(12, keys.length)} / 共 ${keys.length} 个键`))
        for (const [k, v] of keys.slice(0, 12)) {
          const line = el("div", "family")
          line.append(el("span", "f-size warn", `×${v}`))
          line.append(el("code", "refchip", k))
          det.append(line)
        }
        box.append(det)
      }
      if (t.localSearch?.overrides?.length) {
        const det = el("details", "stats-details")
        det.append(el("summary", null, `localSearch 改写样本（${t.localSearch.overrides.length} 条 · 共改写 ${t.localSearch.overridden} 次）`))
        for (const o of t.localSearch.overrides) {
          const line = el("div", "family")
          line.append(
            el("span", "ts-key", `${o.game ?? "?"} seq${o.seq ?? "?"} r${o.round ?? "?"}`),
            el("span", "chip cat-process", LOCAL_SEARCH_TRIGGER_CN[o.trigger] ?? o.trigger ?? "action"),
            el("span", "delta-item warn", `${ACTION_CN[o.baselineActionCase] ?? o.baselineActionCase ?? "?"} → ${ACTION_CN[o.bestActionCase] ?? o.bestActionCase ?? "?"}`),
          )
          if (o.margin != null) line.append(el("span", "chip", `优势 +${roundNum(o.margin, 3)}`))
          det.append(line)
        }
        box.append(det)
      }
      if (t.samples?.length) {
        const det = el("details", "stats-details")
        det.append(el("summary", null, `条目录像（前 ${t.samples.length} 个带新键的取舍点）`))
        for (const s of t.samples) {
          const line = el("div", "trace-sample")
          line.append(el("span", "ts-key", `${s.game} seq${s.seq ?? "?"} r${s.round ?? "?"} ${s.method ?? ""}`))
          if (s.rule) line.append(el("code", "refchip", s.rule))
          if (s.budget) line.append(el("span", null, `budget ${s.budget.spent}/${s.budget.max}${s.budget.hit ? " 闸生效" : ""}${s.budget.filtered ? ` 滤 ${s.budget.filtered}` : ""}`))
          if (s.diceSpent != null) line.append(el("span", null, `diceSpent ${s.diceSpent}${s.diceSpentReset ? " ↻reset" : ""}`))
          if (s.scoreKeys != null) line.append(el("span", null, `scoreBreakdown ${s.scoreKeys} 项`))
          if (s.threatKeys?.length) line.append(el("span", null, `threat ${s.threatKeys.join("/")}`))
          if (s.thenMissBudget?.length) line.append(el("span", null, `thenMissBudget ${s.thenMissBudget.join("、")}`))
          if (s.localSearch) {
            const ls = s.localSearch
            line.append(el("span", ls.overridden ? "delta-item warn" : null, `localSearch(${LOCAL_SEARCH_TRIGGER_CN[ls.trigger] ?? ls.trigger ?? "?"}) ${ls.baseline ?? "?"}→${ls.best ?? "?"}${ls.overridden ? " ✓改写" : ""}`))
          }
          if (s.defeatReplacement) line.append(el("span", "chip cat-self", `补位 ${DEFEAT_SOURCE_CN[s.defeatReplacement] ?? s.defeatReplacement}`))
          if (s.fallback) line.append(el("span", "warn-text", "fallback"))
          det.append(line)
        }
        box.append(det)
      }
    }
    body.append(box)
  }
  return section
}

/** `resultClaims` 的 status → 徽章（deferred / no-target 都不是失败） */
const CLAIM_STATUS_CN = { hit: "命中", miss: "未命中", deferred: "待裁决", "no-target": "无目标" }

/** 数值读数：最多两位小数（bootstrap/均值常带 1e-14 级浮点噪声，直接贴会读成"精度"） */
function roundNum(x, digits = 2) {
  if (typeof x !== "number" || !Number.isFinite(x)) return x == null ? "—" : String(x)
  return String(Math.round(x * 10 ** digits) / 10 ** digits)
}

function renderReflectionPanel(fmt, tree) {
  const rec = batchReadingsOf(tree)?.reflection
  if (!rec) return null
  const reports = rec.reports ?? []
  const verdictDocs = rec.verdicts ?? []
  const gates = rec.gates ?? []
  if (!reports.length && !verdictDocs.length && !gates.length) return null

  const section = sec(
    "①f 反思产物（replay-report · reflection · strength-gate）",
    [
      reports.length ? `replay-report ${reports.length} 份` : null,
      gates.length ? `强度闸 ${gates.length} 组` : null,
      verdictDocs.length ? `reflection ${verdictDocs.length} 份` : null,
    ].filter(Boolean).join(" · "),
    Boolean(gates.length || reports.some((r) => r.resultClaims)),
  )
  section.dataset.section = "reflection"
  const body = section.__body
  body.append(
    el(
      "div",
      "muted plan-note",
      "本区是**这棵树的下一轮修订**（reflect / 强度闸）留下的产物，按 planId 挂回（replay-report 与 reflection 取 basePlanId、强度闸取 gate-report.plans.base.planId）——连不上就不显示，绝不按目录名硬配。",
    ),
  )

  // ── 强度闸（③ rounds 回合数差 + 裁决）──
  for (const g of gates) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode(`强度闸 · ${g.label}`), el("span", "tag", g.pairs != null ? `${g.pairs} 对` : "配对数未知"))
    box.append(h)
    const line = el("div", "gate-line")
    const vb = el("span", `rbadge ${g.verdict === "adopt" ? "add" : g.verdict === "reject" ? "del" : "chg"}`, g.verdict ?? "—")
    vb.title = "plan:gate 三区判据：adopt ⟺ CI 下界 > minEffect；reject ⟺ CI 上界 ≤ 0；其余 inconclusive（局数不足的真实回答）"
    line.append(vb)
    if (g.adoptionBlocked != null) {
      const ab = el("span", `chip ${g.adoptionBlocked ? "cat-threat" : "cat-process"}`, g.adoptionBlocked ? "采纳被阻止" : "采纳未被阻止")
      ab.title = "**采纳决策读 adoptionBlocked，不是 verdict**：普通 inconclusive 放行但留痕（sampling.adoptionNote）"
      line.append(ab)
    }
    if (g.meanDiffPp != null) line.append(el("span", "chip cat-process", `Δ ${ppText(g.meanDiffPp)}（0.5 记分制）`))
    if (g.equivDeltaWrPp != null) line.append(el("span", "chip cat-process", `ΔWR ${ppText(g.equivDeltaWrPp)}`))
    if (g.ci?.lower != null) {
      const cb = el("span", "chip cat-process", `95% CI [${(g.ci.lower * 100).toFixed(1)}, ${(g.ci.upper * 100).toFixed(1)}]pp`)
      cb.title = "gate-report.paired.ci（百分位 bootstrap；存的是 0.5 记分制**分数**，这里 ×100 换成 pp 显示，与 ①d 同一口径）"
      line.append(cb)
    }
    // ③ rounds（回合数差）：缺键时**不画 0**——那是"这份产物没有该键"
    if (g.rounds) {
      const rb = el("span", "chip cat-dice", `回合数 n=${g.rounds.n ?? "—"} · 基线 ${roundNum(g.rounds.baseAvg)} → 修订 ${roundNum(g.rounds.revisedAvg)}（Δ ${roundNum(g.rounds.diffAvg)}）`)
      rb.title = `gate-report.rounds（增量键·回合数差，不是 pp）：diffAvg = mean_i(revisedRounds_i − baseRounds_i)，method=${g.rounds.method ?? "—"}`
      line.append(rb)
    } else {
      const rb = el("span", "chip", "回合数差 n/a")
      rb.title = "该 gate-report 产出时还没有 rounds 键——**不是 0**，不得读作「两边回合数相同」"
      line.append(rb)
    }
    box.append(line)
    if (g.verdictReason) box.append(el("div", "gate-reason", g.verdictReason))
    box.append(el("div", "muted", `修订稿 planId ${g.revisedPlanId ?? "—"} · 产物 ${g.rel}${g.hasBase ? "" : "（缺 base.json）"}${g.hasCandidate ? "" : "（缺 candidate.json）"}`))
    // 修订稿的落盘留痕（sampling 两键：弃牌烧牌风险 / 强度闸放行但留痕）
    const burn = discardBurnRiskOf(g.revisedSampling)
    if (burn) {
      const row = el("div", "reading-row")
      row.append(el("span", "kw", "修订稿弃牌留痕"))
      const list = el("span", "burn-list")
      for (const id of burn) list.append(el("span", "chip cat-threat", `${fmt.idName(id)}(${id})`))
      row.append(list)
      box.append(row)
    }
    const note = adoptionNoteOf(g.revisedSampling)
    if (note) box.append(el("div", `reading-row ${note.error ? "bad-text" : "warn-text"}`, `修订稿 sampling.adoptionNote：${note.note}`))
    for (const w of g.warnings ?? []) box.append(el("div", "muted", String(w)))
    body.append(box)
  }

  // ── replay-report（② resultClaims + patch 账）──
  for (const rep of reports) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode("replay-report"), el("span", "tag", rep.rel.split("/").slice(-1)[0]))
    box.append(h)
    const meta = el("div", "reading-row")
    meta.append(el("span", "kw", "patch"))
    meta.append(el("span", "chip cat-process", `${rep.patches.length} 条 · ${rep.totalAppliedOps ?? "—"} op`))
    if (rep.finalSource) meta.append(el("span", "chip cat-process", `落盘来源 ${rep.finalSource}`))
    if (rep.overwrittenAppliedOps != null) meta.append(el("span", "chip cat-threat", `被全量稿覆盖 ${rep.overwrittenAppliedOps} op`))
    box.append(meta)
    const rc = rep.resultClaims
    if (rc) {
      const rh = el("h4")
      rh.append(document.createTextNode("结果指标 claim（resultClaims）"))
      if (rc.reading) {
        rh.append(
          el(
            "span",
            "tag",
            `读数 ${rc.reading.source ?? "—"} · ${rc.reading.verdict ?? "—"}${rc.reading.pairs != null ? ` · ${rc.reading.pairs} 对` : ""}${rc.reading.winRatePp != null ? ` · ${rc.reading.winRatePp > 0 ? "+" : ""}${rc.reading.winRatePp}pp` : ""}`,
          ),
        )
      } else {
        const nb = el("span", "tag", "无可用读数（全部 deferred）")
        nb.title = "--strength-gate off / 闸没跑到 / 读数陈旧 ⇒ reading = null ⇒ 条目全为 deferred。**不得读作 miss**"
        rh.append(nb)
      }
      box.append(rh)
      if (rc.reading?.note) box.append(el("div", "muted", rc.reading.note))
      for (const c of rc.claims) {
        const line = el("div", "claim-row")
        const badge = el("span", `claim-badge ${c.status ?? "deferred"}`, CLAIM_STATUS_CN[c.status] ?? c.status ?? "—")
        badge.title = "hit / miss 由配对闸读数回填；deferred（无读数或样本不足 N≥20）/ no-target（该语料没有可判点）都**不是失败**"
        line.append(badge)
        line.append(el("code", "refchip", String(c.claim ?? c.metric ?? "")))
        if (c.target) line.append(el("span", "chip cat-process", String(c.target)))
        if (c.detail) line.append(el("span", "claim-detail", String(c.detail)))
        box.append(line)
      }
    } else {
      box.append(el("div", "muted", "该 replay-report 无 resultClaims 键（本轮没有结果指标 claim，或产物产出时该通道尚未落地）"))
    }
    if (rep.revised) {
      const line = el("div", "reading-row")
      line.append(el("span", "kw", "修订稿"))
      line.append(el("span", "chip cat-process", `planId ${rep.revised.planId ?? "—"}`))
      const burn = discardBurnRiskOf(rep.revised.sampling)
      if (burn) line.append(el("span", "chip cat-threat", `弃牌烧牌风险 ${burn.length} 张`))
      const note = adoptionNoteOf(rep.revised.sampling)
      if (note) line.append(el("span", `chip ${note.error ? "cat-threat" : "cat-warn"}`, note.error ? "强度闸未跑成" : "放行留痕"))
      box.append(line)
    }
    body.append(box)
  }

  // ── reflection.json（ruleVerdicts；顶层段 op 的归因键 budget / values）──
  for (const v of verdictDocs) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode("reflection 裁决"), el("span", "tag", `${v.ruleVerdicts.length} 条`))
    if (v.revisedPlanId) h.append(el("span", "tag", `修订稿 ${v.revisedPlanId}`))
    box.append(h)
    for (const rv of v.ruleVerdicts) {
      const line = el("div", "gate-line")
      const isSectionOp = rv.ruleRef === "budget" || rv.ruleRef === "values"
      const b = el("span", `rbadge ${rv.verdict === "revise" ? "mod" : rv.verdict === "keep" ? "add" : "chg"}`, rv.verdict ?? "—")
      b.title = rv.source === "patch" ? "来源 = patch（本条的修订由一条 op 承载）" : `来源 ${rv.source ?? "—"}`
      line.append(b)
      const ref = el("code", "refchip", String(rv.ruleRef ?? ""))
      if (isSectionOp) {
        ref.title = rv.ruleRef === "budget" ? "顶层段 op revise_budget（perTurn 整段替换 / null 删段）的归因键" : "顶层段 op revise_values（values 整段替换 / null 删段）的归因键"
        line.append(ref)
        line.append(el("span", "chip cat-dice", rv.ruleRef === "budget" ? "revise_budget（顶层段）" : "revise_values（顶层段）"))
      } else line.append(ref)
      if (rv.falsifiableClaim) line.append(el("span", "chip cat-process", `claim ${rv.falsifiableClaim}`))
      box.append(line)
      if (rv.justification) box.append(el("div", "claim-detail", rv.justification))
    }
    body.append(box)
  }
  return section
}

/** 一条 issue / warning → 行（category 走中文词表，未知原样）*/
function anchorIssueLine(issue, kind) {
  const line = el("div", "opening-row")
  line.append(el("span", `rbadge ${kind === "warning" ? "warn" : "bad"}`, ANCHOR_ISSUE_CN[issue?.category] ?? issue?.category ?? kind))
  line.append(el("code", "refchip", String(issue?.path ?? "")))
  line.append(el("span", null, String(issue?.message ?? "")))
  return line
}

/**
 * ①c 锚点断言（`<planFile>.anchor-assertions.json` / batch 归档 `plan.sideN.anchor-assertions.json`）。
 *
 * 这是**起草阶段**的机检读数（`cli/author-anchor-check.ts`）：锚点先写数值断言
 * （killMath 斩杀线 / comboLines 连击线），机检再把它们与牌表、卡面事实表对账。
 * 与 ①b 实战证据的区别：那条腿是「跑过才知道」，本条腿是「写的时候就该对」。
 * 旁档是**增量演进**的（P5/P7/P9/P3/P10 陆续加键），缺键一律按「该产物产出时
 * 还没有这个通道」处理，不按「值为 0/无问题」处理。
 */
function renderAnchorPanel(fmt, tree) {
  const a = tree.anchor
  const killMath = a?.killMath ?? []
  const comboLines = a?.comboLines ?? []
  const warnings = a?.warnings ?? []
  const subtitle = !a
    ? "该树没有锚点断言旁档（未用 --anchor 起草，或旁档未随产物归档）"
    : [
        `${killMath.length} 条 killMath`,
        `${comboLines.length} 条 comboLines`,
        a.attempts != null ? `锚点阶段 ${a.attempts} 次尝试` : "尝试次数 n/a",
        a.warnings === undefined ? "warning 通道 n/a" : `${warnings.length} 条 warning`,
      ].join(" · ")
  const section = sec("①c 锚点断言（author-anchor-check）", subtitle, Boolean(a))
  section.dataset.section = "anchor"
  const body = section.__body
  if (!a) {
    body.append(
      el(
        "div",
        "muted",
        "旁档由 `plan:author --anchor` 两阶段起草产出，`plan:batch` 随主计划归档为 `plan.side0.anchor-assertions.json`。缺档 ≠ 断言有问题，只表示这棵树不是带锚点起草的。",
      ),
    )
    return section
  }

  const head = el("div", "opening-row")
  head.append(el("span", "chip cat-process", a.version ?? "—"))
  if (a.gameVersion) head.append(el("span", "chip cat-process", `版本钉扎 ${a.gameVersion}`))
  if (a.attempts != null) {
    const chip = el("span", `chip ${a.attempts > 1 ? "cat-threat" : "cat-process"}`, `尝试 ${a.attempts} 次`)
    chip.title = "锚点阶段总尝试次数（首轮即过 = 1）；增量可选键，旧旁档无此键"
    head.append(chip)
  }
  if (a.checkedAt) head.append(el("span", "muted", `机检于 ${a.checkedAt}`))
  body.append(head)

  // 首轮合规账（增量可选键）：attempts/firstAttemptIssues 缺一即按 n/a
  if (a.firstAttemptIssues !== undefined) {
    const first = Array.isArray(a.firstAttemptIssues) ? a.firstAttemptIssues : []
    const line = el("div", "opening-row")
    line.append(el("span", "kw", "首轮"))
    line.append(el("span", first.length ? "rbadge bad" : "rbadge good", first.length ? `首轮失败 ${first.length} 项` : "首轮即过"))
    body.append(line)
    for (const it of first.slice(0, 12)) body.append(anchorIssueLine(it, "issue"))
  } else {
    body.append(el("div", "muted", "首轮合规账 n/a（旧旁档无 attempts/firstAttemptIssues）"))
  }

  // ── killMath ──
  const km = el("div", "subblock")
  km.append(el("h4", null, "斩杀线断言（killMath）", el("span", "tag", "数值 × 牌表存在性 × 卡面事实表")))
  if (!killMath.length) km.append(el("div", "muted", "（无 killMath 断言）"))
  for (const e of killMath) {
    const row = el("div", "opening-row anchor-row")
    row.append(anchorStatusChip(e.status))
    row.append(el("span", "chip cat-observability", `#${e.index}`))
    if (e.characterDefId != null) row.append(el("span", "chip cat-self", fmt.idName(e.characterDefId)))
    row.append(el("span", "chip cat-process", `${SKILL_TYPE_CN[e.skillType] ?? e.skillType ?? "技能类型未给"}`))
    if (e.skillDefId != null) {
      const c = el("span", "chip cat-hand", `指名 ${fmt.idName(e.skillDefId)}`)
      c.title = "P5 增量键 skillDefId：给出时不再按 skillType 展开全变体"
      row.append(c)
    }
    if (e.damage != null) row.append(el("span", "chip cat-dice", `伤害 ${e.damage}`))
    if (e.killsHp != null) {
      const c = el("span", "chip cat-threat", `宣称斩杀 ${e.killsHp} HP`)
      c.title = "P9 增量键 killsHp：> damage 时报 kills-hp-unreachable"
      row.append(c)
    }
    if (e.costAssertion) row.append(el("span", "chip cat-dice", `费用断言 ${e.costAssertion}`))
    if (e.source) row.append(el("span", "muted", e.source))
    // 三腿（P7）：未给整个 legs 键 = 旧旁档，整块不画
    if (e.legs) {
      const legs = el("span", "chip cat-process")
      legs.append(
        document.createTextNode(
          `腿：费用 ${ANCHOR_LEG_CN[e.legs.cost] ?? e.legs.cost} · 伤害 ${ANCHOR_LEG_CN[e.legs.damage] ?? e.legs.damage} · 前提 ${ANCHOR_PREREQ_LEG_CN[e.legs.prereq] ?? e.legs.prereq}`,
        ),
      )
      legs.title = "三腿解耦读数（P7）：absent = 该腿输入字段没写，不是核对失败"
      row.append(legs)
    }
    if (e.basis) {
      const b = el("span", "chip cat-board", `判据 ${ANCHOR_BASIS_CN[e.basis.verdict] ?? e.basis.verdict}`)
      b.title = `变体 ${(e.basis.variantDefIds ?? []).join("/") || "—"} · Σ段 ${(e.basis.baseSums ?? []).map((x) => (x == null ? "dynamic" : x)).join("/") || "—"} · 生效阈值 ${e.basis.threshold ?? "—"}`
      row.append(b)
    }
    if (e.detail) row.append(el("span", "reason reason-inline", e.detail))
    km.append(row)
    // 受控 prereq（P3）：解析结果 + 附着可达性 + 加成对账
    const p = e.prereq
    if (p) {
      const pl = el("div", "opening-row anchor-subrow")
      pl.append(el("span", "kw", "PREREQ"))
      pl.append(el("span", `chip ${p.controlled ? "cat-board" : "cat-threat"}`, p.controlled ? `受控反应 ${REACTION_CN[p.reaction] ?? p.reaction}` : "自由文本（不旁路超余量）"))
      if (p.auraOnTarget) pl.append(el("span", "chip cat-observability", `需目标附着 ${ELEMENT_CN[p.auraOnTarget] ?? p.auraOnTarget}`))
      if (p.bonusPerInstance != null) pl.append(el("span", "chip cat-dice", `声明加成 +${p.bonusPerInstance}/实例`))
      if (p.expectedBonus != null) pl.append(el("span", "chip cat-dice", `推导加成 +${p.expectedBonus}/实例`))
      if (p.bonusUpperBound != null) pl.append(el("span", "chip cat-dice", `可达上界 +${p.bonusUpperBound}`))
      if (p.reachable != null) pl.append(el("span", `chip ${p.reachable ? "cat-board" : "cat-threat"}`, p.reachable ? "附着可达" : "附着不可达"))
      if (p.extraConditions?.length) pl.append(el("span", "chip cat-hand", `额外前提 ${p.extraConditions.map((d) => fmt.idName(d)).join("/")}`))
      km.append(pl)
    }
  }
  body.append(km)

  // ── comboLines ──
  const cl = el("div", "subblock")
  cl.append(el("h4", null, "连击线断言（comboLines）", el("span", "tag", "最早回合 / 必需卡 / 骰子需求")))
  if (!comboLines.length) cl.append(el("div", "muted", "（无 comboLines 断言）"))
  for (const e of comboLines) {
    const row = el("div", "opening-row anchor-row")
    row.append(anchorStatusChip(e.status))
    row.append(el("span", "chip cat-observability", `#${e.index}`))
    row.append(el("span", "act useSkill", e.name ?? "（无名）"))
    if (e.earliestRound != null) row.append(el("span", "chip cat-process", `最早第 ${e.earliestRound} 回合`))
    if (e.diceNeeded) row.append(el("span", "chip cat-dice", e.diceNeeded))
    if (e.requiredCardDefIds?.length) {
      row.append(el("span", "chip cat-hand", `必需 ${e.requiredCardDefIds.map((d) => fmt.idName(d)).join("/")}`))
    }
    if (e.detail) row.append(el("span", "reason reason-inline", e.detail))
    cl.append(row)
  }
  body.append(cl)

  // ── warnings（P5/P3 非阻断通道；旧旁档无整个键）──
  const wn = el("div", "subblock")
  wn.append(el("h4", null, "非阻断 warning", el("span", "tag", "不进重试、不进首轮合规账")))
  if (a.warnings === undefined) wn.append(el("div", "muted", "该旁档产出时还没有 warning 通道（n/a，不是「无 warning」）"))
  else if (!warnings.length) wn.append(el("div", "muted", "（无）"))
  else for (const w of warnings) wn.append(anchorIssueLine(w, "warning"))
  body.append(wn)

  // ── unchecked ──
  const un = el("div", "subblock")
  const unchecked = a.unchecked ?? []
  un.append(el("h4", null, "未校核清单（unchecked）", el("span", "tag", "降级放行，不是错误")))
  if (!unchecked.length) un.append(el("div", "muted", "（无）"))
  else {
    const ul = el("ul", "threats")
    for (const t of unchecked) ul.append(el("li", null, String(t)))
    un.append(ul)
  }
  body.append(un)

  // ── linkage（P10 第一阶段：锚点 ↔ 树数值联动读数，纯测量）──
  const lk = a.linkage
  if (lk) {
    const box = el("div", "subblock")
    const t = lk.totals ?? {}
    box.append(
      el(
        "h4",
        null,
        "锚点 ↔ 树联动（linkage）",
        el("span", "tag", "纯读数：adopted=false 不是错误，策略有权不用某个斩杀线"),
      ),
    )
    const row = el("div", "metric-row ev-metric-row")
    const metric = (label, value, hint) => {
      const item = el("span", "metric ev-metric")
      item.append(el("span", "m-label", label), el("b", "m-value", value))
      item.title = hint
      row.append(item)
    }
    metric("采纳率", t.adoptionRate == null ? "n/a" : `${(t.adoptionRate * 100).toFixed(0)}%`, "adoptedEntries / killMathEntries；无条目 ⇒ n/a（不得读作 0）")
    metric("被引用", `${t.referencedEntries ?? 0}/${t.killMathEntries ?? 0}`, "至少被一条规则引用的锚点条目数")
    metric("采纳条目", String(t.adoptedEntries ?? 0), "命中的规则里至少一条带 damage_min 或 kills: true")
    metric("命中规则", `${t.matchedRules ?? 0}/${t.rulesTotal ?? 0}`, "被至少一条 killMath 命中的去重规则数 / 全树规则数")
    metric("damage_min", String(t.damageMinRules ?? 0), "全树带 then.damage_min 的规则数（不限于命中）")
    metric("kills", String(t.killsRules ?? 0), "全树带 then.kills === true 的规则数")
    box.append(row)
    for (const e of lk.entries ?? []) {
      const line = el("div", "opening-row anchor-row")
      line.append(el("span", `rbadge ${e.referenced ? "good" : "warn"}`, e.referenced ? "有规则引用" : "树中无引用"))
      line.append(el("span", `rbadge ${e.adopted ? "good" : "warn"}`, e.adopted ? "数字已采纳" : "数字未采纳"))
      line.append(el("span", "chip cat-observability", `#${e.index}`))
      if (e.characterDefId != null) line.append(el("span", "chip cat-self", fmt.idName(e.characterDefId)))
      if (e.damage != null) line.append(el("span", "chip cat-dice", `锚点伤害 ${e.damage}`))
      line.append(el("span", "chip cat-process", `对齐 ${e.matchBy ?? "none"}`))
      if (e.source) line.append(el("span", "muted", e.source))
      box.append(line)
      for (const r of e.rules ?? []) {
        const rl = el("div", "opening-row anchor-subrow")
        rl.append(el("span", "kw", "RULE"))
        rl.append(el("code", "refchip", r.ruleKey))
        rl.append(el("span", `chip ${r.kills ? "cat-threat" : r.damageMin != null ? "cat-dice" : "cat-process"}`, r.kills ? "kills" : r.damageMin != null ? `damage_min ${r.damageMin}` : "无数值闸"))
        if (r.skillDefId != null) rl.append(el("span", "chip cat-hand", fmt.idName(r.skillDefId)))
        if (!r.characterGuard) rl.append(el("span", "chip cat-threat", "无出战守卫（仅凭 skill_type 对齐）"))
        if (r.whenSummary?.length) rl.append(el("span", "muted", r.whenSummary.join(" ∧ ")))
        box.append(rl)
      }
    }
    if (lk.notes?.length) for (const n of lk.notes) box.append(el("div", "muted", n))
    body.append(box)
  }
  return section
}

/** ①g V3 / V3-Me 演化与血缘档案（仅 V3 layout 树渲染） */
function renderV3TreeSection(fmt, tree, ds) {
  const v3 = tree?.v3
  if (!v3) return null
  const hint = `${v3.arm} · ${V3_STAGE_CN[v3.stageKind] ?? v3.stageKind}`
  const isV4 = v3.armVersion === "v4"
  const section = sec(`①g ${isV4 ? "V4" : "V3"} 演化档案`, hint, true)
  section.dataset.section = "v3-evolution"
  const body = section.__body

  // 1. 血缘、行为指纹与父代链接
  const linBox = el("div", "subblock")
  linBox.append(el("h4", null, "血缘与身份"))
  const row1 = el("div", "opening-row")
  if (isV4) row1.append(el("span", "badge v4-tag", "V4"))
  row1.append(
    el("span", "chip cat-process", `臂 ${v3.arm}`),
    el("span", "chip cat-board", isV4 ? (v3.pipeline === "population" ? "V4-Me 种群" : "V4 单线双速") : (v3.pipeline === "population" ? "MeEvo 种群" : "V3 单线双速")),
    el("span", "chip cat-hand", v3.toolMode === "tool" ? "Tool 沙盒臂" : "Mental 心算臂"),
  )
  if (v3.behaviorId) row1.append(el("span", "chip", `behaviorId ${v3.behaviorId.slice(0, 12)}`))
  if (v3.checkpointRounds?.length) row1.append(el("span", "chip cat-self", `检查点 ${v3.checkpointRounds.map((r) => `r${r}`).join("/")}`))
  if (v3.isPublished) row1.append(el("span", "chip cat-self", `★ 最终发布${v3.publishedAs ? ` (${v3.publishedAs})` : ""}`))
  linBox.append(row1)

  const pop = v3.population
  if (pop?.parentBehaviorIds?.length) {
    const prow = el("div", "opening-row")
    prow.append(el("span", "kw", "血缘父代"))
    for (const pbid of pop.parentBehaviorIds) {
      const pt = treesOf(ds).find((x) => x.unit === v3.arm && x.layer === "general" && x.v3?.behaviorId === pbid)
      const chip = el("button", "chip cat-hand v3-parent-link", pt ? `${pt.gen} (${pbid.slice(0, 8)}) →` : pbid.slice(0, 12))
      chip.type = "button"
      if (pt) {
        chip.title = `跳转到父代 ${pt.gen} (${pt.relPath})`
        chip.addEventListener("click", () => selectTree(pt))
      }
      prow.append(chip)
    }
    linBox.append(prow)
  }
  if (pop?.mechanism) {
    const mrow = el("div", "opening-row")
    mrow.append(el("span", "kw", "机制指纹"), el("code", "refchip", pop.mechanism))
    linBox.append(mrow)
  }
  if (pop?.summary) {
    linBox.append(el("div", "kw", "公开设计说明 TH"), el("div", "v3-prose", pop.summary))
  }
  if (pop?.mutationSummary) {
    linBox.append(el("div", "kw", "变异说明 mutationSummary"), el("div", "v3-prose", pop.mutationSummary))
  }
  body.append(linBox)

  // 2. 单线采纳闸（gate.json）与慢环重写摘要（rewrite.v3.summary.json）
  if (v3.gate) {
    const g = v3.gate
    const gbox = el("div", "subblock")
    const gh = el("h4")
    gh.append(
      document.createTextNode("单线采纳闸（gate.json）"),
      el("span", "tag", `${g.mode === "slow" ? "慢环 rewrite" : "快环 patch"} · ${g.decision ?? "—"}${g.guard ? ` / ${g.guard}` : ""}`),
    )
    gbox.append(gh)
    if (g.reason) gbox.append(el("div", "v3-prose", g.reason))
    if (g.pools?.length) {
      const wrap = el("div", "ov-wrap")
      const tab = el("table", "script-table")
      const th = el("thead")
      const htr = el("tr")
      for (const h of ["池", "类型", "配对 n", "Δ (pp)", "95% CI (pp)", "裁决", "退化"]) htr.append(el("th", null, h))
      th.append(htr)
      tab.append(th)
      const tb = el("tbody")
      for (const p of g.pools) {
        const tr = el("tr")
        const ciStr = p.ci ? `[${(p.ci[0] * 100).toFixed(1)}, ${(p.ci[1] * 100).toFixed(1)}]` : "—"
        tr.append(
          el("td", null, p.label ?? "—"),
          el("td", null, p.kind ?? "—"),
          el("td", "num", p.n != null ? String(p.n) : "—"),
          el("td", "num", p.meanDiffPp != null ? `${p.meanDiffPp >= 0 ? "+" : ""}${p.meanDiffPp.toFixed(1)}` : "—"),
          el("td", "num", ciStr),
          el("td", null, p.verdict ?? "—"),
          el("td", null, p.regressed ? "是" : "否"),
        )
        tb.append(tr)
      }
      tab.append(tb)
      wrap.append(tab)
      gbox.append(wrap)
    }
    body.append(gbox)
  }

  if (v3.rewrite) {
    const rw = v3.rewrite
    const rbox = el("div", "subblock")
    rbox.append(el("h4", null, `慢环重写摘要（${rw.turns ?? "—"} 轮）`))
    const rrow = el("div", "opening-row")
    rrow.append(
      el("span", "chip", `规则 ${rw.oldRules ?? "?"} → ${rw.newRules ?? "?"}`),
      el("span", "chip", `planId ${rw.oldPlanId ?? "—"} → ${rw.newPlanId ?? "—"}`),
    )
    if (rw.replayDiff?.changeRate != null) {
      rrow.append(el("span", "chip cat-process", `静态回放变化 ${(rw.replayDiff.changeRate * 100).toFixed(1)}% (${rw.replayDiff.changedPoints}/${rw.replayDiff.totalPoints})`))
    }
    if (rw.tokens?.prompt != null) {
      rrow.append(el("span", "chip", `Token ${(rw.tokens.prompt + rw.tokens.completion).toLocaleString()} (缓存 ${(rw.tokens.cached ?? 0).toLocaleString()})`))
    }
    rbox.append(rrow)
    if (rw.replayDiff?.openingSummary) rbox.append(el("div", "muted plan-note", rw.replayDiff.openingSummary))
    body.append(rbox)
  }

  // 3. 种群评测历史与自主中间指标 PlanMetricV1
  if (pop?.evaluations?.length) {
    const ebox = el("div", "subblock")
    ebox.append(el("h4", null, "种群 CRN 评测与自主中间指标（PlanMetricV1）"))
    for (const ev of pop.evaluations) {
      const erow = el("div", "opening-row")
      erow.append(
        el("span", "chip gen", `g${ev.generation ?? "?"}`),
        el("span", "chip cat-process", `${ev.phase ?? "eval"} · ${ev.poolId ?? ""}`),
        el("span", "chip cat-self", `得分 ${ev.score != null ? (ev.score * 100).toFixed(1) + "%" : "—"} (${ev.games ?? "?"} 局)`),
      )
      const metrics = ev.metrics ?? {}
      for (const mId of ["fixed_dealt_r1", "fixed_hurt_r1", "fixed_act_hp_end_r1", "fixed_dice_left_r1", "fixed_dice_usable_r1"]) {
        const mean = metrics[`${mId}.mean`]
        if (mean == null) continue
        const rate = metrics[`${mId}.measurableRate`]
        const chip = el("span", "chip cat-board", `${V3_METRIC_CN[mId] ?? mId} ${Number(mean).toFixed(2)}`)
        if (rate != null) chip.title = `可测率 ${(rate * 100).toFixed(0)}% (n=${metrics[`${mId}.n`] ?? "?"})`
        erow.append(chip)
      }
      ebox.append(erow)
    }
    body.append(ebox)
  }

  // 4. 条件多轴开局声明（route-compare v3）
  if (v3.routeCompare) {
    const rc = v3.routeCompare
    const rcbox = el("div", "subblock")
    rcbox.append(el("h4", null, `条件多轴开局声明（${rc.status ?? "—"} · ${rc.skeletonPolicy ?? ""}）`))
    if (rc.sharedPrefix?.length) {
      const srow = el("div", "opening-row")
      srow.append(el("span", "kw", "共用前手"))
      for (const a of rc.sharedPrefix) srow.append(el("span", "chip cat-hand", `${a.kind}: ${a.defId ? fmt.idName(a.defId) : "—"}`))
      rcbox.append(srow)
    }
    const renderAxis = (ax, isMain) => {
      if (!ax) return
      const ac = el("div", "v3-axis-card")
      const top = el("div", "opening-row")
      top.append(
        el("span", `chip ${isMain ? "cat-process" : "cat-dice"}`, `${isMain ? "主轴" : "条件轴"} ${ax.id ?? ""}`),
        el("span", "chip cat-hand", ax.keyCard ? `关键牌「${fmt.idName(ax.keyCard)}」` : "默认线（无关键牌）"),
      )
      if (ax.r1Dice) top.append(el("span", "chip cat-dice", `R1 骰 ${ax.r1Dice.start ?? 8} → 花 ${ax.r1Dice.totalSpent ?? "?"} 余 ${ax.r1Dice.end ?? "?"}`))
      for (const en of ax.r1EndEnergy ?? []) {
        top.append(el("span", "chip cat-self", `R1 末「${fmt.idName(en.characterDefId)}」充能 ${en.energy}`))
      }
      ac.append(top)
      if (ax.actions?.length) {
        const arow = el("div", "opening-row")
        arow.append(el("span", "kw", "序列"))
        for (const a of ax.actions) arow.append(el("span", "chip", `${a.kind}:${a.defId ? fmt.idName(a.defId) : "—"}`))
        ac.append(arow)
      }
      if (ax.rationale) ac.append(el("div", "muted plan-note", `理由：${ax.rationale}`))
      if (ax.tradeoff) ac.append(el("div", "muted plan-note", `权衡：${ax.tradeoff}`))
      rcbox.append(ac)
    }
    renderAxis(rc.mainAxis, true)
    for (const b of rc.branches ?? []) renderAxis(b, false)
    body.append(rcbox)
  }

  // 5. Tool 沙盒推演 & 分层 lintObservations
  if (v3.sandbox || v3.lintObservations) {
    const tbox = el("div", "subblock")
    tbox.append(el("h4", null, "Tool 沙盒推演与 V3 静态观测"))
    if (v3.sandbox) {
      const sb = v3.sandbox
      const srow = el("div", "opening-row")
      srow.append(
        el("span", "chip cat-board", `受理 ${sb.callsAccepted ?? 0} · 拒绝 ${sb.callsRejected ?? 0}`),
        el("span", "chip cat-process", `COR 授予 ${sb.corGranted ?? 0} / 上限 ${sb.corMax ?? "—"}`),
      )
      tbox.append(srow)
      for (const rec of sb.records ?? []) {
        const rdiv = el("div", "v3-axis-card")
        const head = el("div", "opening-row")
        head.append(
          el("span", "chip", `#${rec.seq ?? "?"} turn ${rec.turn ?? "?"} · ${rec.tool ?? "sandbox"}`),
          el("span", `chip ${rec.accepted ? "cat-self" : "cat-opponent"}`, rec.accepted ? "受理" : `拒绝 (${rec.code ?? "err"})`),
        )
        if (rec.wallMs != null) head.append(el("span", "chip", `${rec.wallMs} ms`))
        rdiv.append(head)
        if (rec.steps?.length) {
          const pills = el("div", "v3-step-pills")
          for (const st of rec.steps) {
            pills.append(el("span", `v3-step-pill ${st.ok ? "ok" : "bad"}`, `步${st.index + 1} ${st.ok ? "✓" : st.code ?? "✗"}`))
          }
          rdiv.append(pills)
        }
        if (rec.detailRedacted) rdiv.append(el("div", "muted plan-note", rec.detailRedacted))
        tbox.append(rdiv)
      }
    }
    if (v3.lintObservations && Object.keys(v3.lintObservations).length) {
      const lrow = el("div", "opening-row")
      lrow.append(el("span", "kw", "Advisory 观测"))
      for (const [k, v] of Object.entries(v3.lintObservations)) lrow.append(el("span", "chip", `${k}: ${v}`))
      tbox.append(lrow)
    }
    body.append(tbox)
  }

  return section
}

/** 主渲染：一棵树 */
function renderTree(card, fmt, plan, tree, { diffBase, diffBasePlan } = {}) {
  const s = tree.summary
  const chains = flagChains(plan)
  fmt = withFlagSources(fmt, chains)

  card.append(statusBar(tree, diffBase?.summary))
  card.append(renderMeta(fmt, tree))
  const tocAnchor = el("div", "section-toc")
  card.append(tocAnchor)

  // 实战命中表（有证据才非 null；renderChain 据此在每张规则卡上标命中次数）
  const ev = state.showHits ? evidenceOf(tree) : null
  const hits = ev?.perRuleHits ?? null
  const thenMiss = ev?.perRuleThenMiss ?? null
  const mesh = meshOf(plan)

  // 代际差异：全局链 + 各阶段 + 开局（一次算出，面板与规则链共用，避免两套口径）
  const delta = diffBasePlan ? diffPlans(diffBasePlan, plan) : null
  const globalGroup = delta?.groups.find((g) => g.key === "global") ?? null

  // ── ⓪ 本代变更 ──
  if (delta && diffBase) card.append(renderChangePanel(fmt, diffBase, diffBasePlan, tree, plan, delta))

  // ── 预测 ──
  const pred = sec("① 赛前预测", "校准数据源：胜率自估 / 预期轮数 / 置信度 / 关键威胁")
  const pbox = el("div", "subblock")
  const prow = el("div", "opening-row")
  prow.append(
    el("span", "chip cat-process", `胜率自估 ${(s.predictions.winRateEstimate * 100).toFixed(0)}%`),
    el("span", "chip cat-process", `预期 ${s.predictions.expectedRounds} 轮`),
    el("span", "chip cat-process", `置信度 ${s.predictions.confidence}`),
  )
  pbox.append(prow)
  if (s.predictions.keyThreats?.length) {
    const ul = el("ul", "threats")
    for (const t of s.predictions.keyThreats) ul.append(el("li", null, t))
    pbox.append(ul)
  }
  pred.__body.append(pbox)
  card.append(pred)

  // ── ①b 实战证据（自估胜率 vs 真的跑出来的胜率，摆在一起看）──
  card.append(renderEvidencePanel(fmt, tree))

  // ── ①c 锚点断言（起草阶段机检；缺旁档时只给一句说明）──
  card.append(renderAnchorPanel(fmt, tree))

  // ── ①d 测量读数（protocol v3 家族；与树按 planId 连接）──
  card.append(renderReadingsPanel(fmt, tree))

  // ── ①e 对局读数（L1 批次：run summary 新键 + trace 条目录像）：无读数 ⇒ null，不渲染 ──
  const runPanel = renderRunReadingPanel(fmt, tree)
  if (runPanel) card.append(runPanel)

  // ── ①f 反思产物（L1 批次：replay-report / reflection / strength-gate）：无产物 ⇒ null ──
  const reflectPanel = renderReflectionPanel(fmt, tree)
  if (reflectPanel) card.append(reflectPanel)

  // ── ①g V3 / V3-Me 演化档案（仅 V3 数据集渲染）──
  const v3Panel = renderV3TreeSection(fmt, tree, state.data)
  if (v3Panel) card.append(v3Panel)

  // ── 开局 ──
  const opening = sec("② 开局与选牌（opening / selectCard）", "赛前定牌：出战 / 换牌 / 重掷 / selectCard 选牌")
  opening.__body.append(renderOpening(fmt, plan))
  opening.__body.append(renderDeckPanel(fmt, "我方牌组", tree.ownDeckCode, state.shareId))
  if (tree.opponentDeckCode) opening.__body.append(renderDeckPanel(fmt, "对手牌组", tree.opponentDeckCode, state.shareId))
  card.append(opening)

  // ── ③ 意图网（GamePlanV2 才有）──
  const meshSection = renderMeshSection(fmt, plan, { meshDelta: delta?.mesh ?? null, hits, thenMiss, layer: tree.layer, label: tree.label })
  if (meshSection) card.append(meshSection)

  // ── ③a 脚本台账（option sequences P1/P2；无脚本面的树返回 null ⇒ 不渲染空章节）──
  const ledgerSection = renderScriptLedgerSection(fmt, plan, tree, { hits })
  if (ledgerSection) card.append(ledgerSection)

  // ── ③b 阶段（V2 里 phases 仍可与 intents 并存，故两节都要渲染）──
  const phases = sec(
    meshSection ? "③b 阶段闸（phases）" : "③ 阶段闸（phases）",
    "命中某阶段 ⇒ 其规则整体前置到本层 global 链之前",
  )
  if (!(plan.phases ?? []).length) phases.__body.append(el("div", "muted", "（无阶段）"))
  for (const ph of plan.phases ?? []) {
    const box = el("div", "subblock")
    const h = el("h4")
    h.append(document.createTextNode(`阶段 ${ph.phaseId}`), el("span", "tag", `${(ph.rules ?? []).length} 条规则`))
    box.append(h)
    const gate = el("div", "opening-row")
    gate.append(el("span", "kw", "WHEN"))
    for (const c of ph.when ?? []) gate.append(chipFor(fmt, c))
    if (!(ph.when ?? []).length) gate.append(el("span", "chip cat-process", "恒真"))
    box.append(gate)
    const phaseGroup = delta?.groups.find((g) => g.key === `phase:${ph.phaseId}`) ?? null
    box.append(
      renderChain(fmt, ph.rules, {
        match: phaseGroup?.match ?? null,
        baseRules: phaseGroup?.baseRules ?? null,
        shadowed: findShadowed(ph.rules),
        hits,
        thenMiss,
        hitKey: (rule) => ({ scope: "phase", phaseId: ph.phaseId, priority: rule?.priority, layer: tree.layer, label: tree.label }),
      }),
    )
    phases.__body.append(box)
  }
  card.append(phases)

  // ── ④ 全局规则链 ──
  const rulesSec = sec(
    "④ 全局规则链（rules）",
    `共 ${(plan.rules ?? []).length} 条 · 层内与阶段规则一起按 priority 升序求值，首个全真者胜出`
      + (mesh ? ` · 与 ${mesh.nodes.length} 个意图的局部链共同构成决策面` : ""),
  )
  rulesSec.__body.append(
    renderChain(fmt, plan.rules, {
      match: globalGroup?.match ?? null,
      baseRules: globalGroup?.baseRules ?? null,
      shadowed: findShadowed(plan.rules),
      hits,
      thenMiss,
      hitKey: (rule) => ({ scope: "global", priority: rule?.priority, layer: tree.layer, label: tree.label }),
    }),
  )
  if (globalGroup?.match?.removed.length) {
    const del = el("div", "subblock")
    del.append(el("h4", null, `上一代被删除的规则（${globalGroup.match.removed.length} 条）`))
    for (const i of globalGroup.match.removed) {
      del.append(renderRuleSummary(fmt, globalGroup.baseRules[i], "removed"))
    }
    rulesSec.__body.append(del)
  }
  card.append(rulesSec)

  // ── ④b 计划旗标链（F1）：只在真的用了旗标时渲染 ──
  if (chains.length) card.append(renderFlagChains(chains, fmt))

  // ── ④c 顶层决策面段（values / budget / scoreWeights，L1-3/5/9）：三段全无 ⇒ null，不渲染 ──
  const planSections = renderPlanSections(fmt, plan)
  if (planSections) card.append(planSections)

  // ── ④d~④f V4 增量顶层段（handPolicy / localSearch / roles）：未声明 ⇒ null，不渲染 ──
  const handPolicySection = renderHandPolicySection(fmt, plan)
  if (handPolicySection) card.append(handPolicySection)
  const localSearchSection = renderLocalSearchSection(fmt, plan)
  if (localSearchSection) card.append(localSearchSection)
  const rolesSection = renderRolesSection(fmt, plan)
  if (rolesSection) card.append(rolesSection)

  // ── ⑦ 环境随机段（B7-a `plan.chance`；无该段 ⇒ null，不渲染空章节）──
  const chanceSection = renderChanceSection(fmt, plan)
  if (chanceSection) card.append(chanceSection)

  // ── 冗余模式（pattern-stats）──
  const redundancy = renderRedundancy(tree, diffBase)
  if (redundancy) card.append(redundancy)

  // ── 兜底 ──
  const fb = sec("⑥ 兜底（fallback）", "全部规则未命中时的策略")
  const fbox = el("div", "fallback", FALLBACK_CN[s.fallback] ?? s.fallback ?? "—")
  fb.__body.append(fbox)
  card.append(fb)

  // 填充章节快速跳转条
  tocAnchor.append(el("span", "toc-label", "章节"))
  for (const secNode of card.querySelectorAll(":scope > .section")) {
    const headText = secNode.querySelector(".section-head")?.childNodes?.[1]?.textContent?.trim() ?? ""
    if (!headText) continue
    const shortTitle = headText.replace(/（.*$/, "").trim()
    const b = el("button", "toc-btn", shortTitle)
    b.type = "button"
    b.addEventListener("click", () => {
      secNode.classList.remove("collapsed")
      secNode.scrollIntoView({ behavior: "smooth", block: "start" })
    })
    tocAnchor.append(b)
  }

  return card
}

/** 组合链：Single 整体前置 + General（复刻 rule-chain.ts 的层主序） */
function renderCombined(fmt, entries) {
  const box = el("div")
  const note = el("div", "subblock")
  note.append(
    el(
      "div",
      "muted",
      "执行期真实顺序 = 各层链依次拼接（层主序优先于 priority）：Single 层整体先于 General 层；层内为「命中阶段规则 + global 规则」按 priority 稳定排序。此处按静态上界展示全部阶段规则。",
    ),
  )
  box.append(note)
  // entries 已经是真实求值顺序（层主序 + 层内 priority），故用 InOrder 版本，不再重排
  const shadowed = findShadowedInOrder(entries.map((e) => e.rule))
  const chain = el("div", "chain")
  entries.forEach((e, i) => {
    const row = el("article", "rule")
    const idx = el("div", "rule-idx", String(i + 1))
    const card = el("div", "rule-card")
    card.dataset.text = fmt.ruleText(e.rule)
    if (shadowed.has(i)) {
      card.classList.add("is-shadowed")
      const b = el("div", "rule-badges")
      b.append(el("span", "rbadge shadow", "遮蔽"))
      card.append(b)
    }
    const whenLine = el("div", "rule-line")
    whenLine.append(el("span", "kw", "WHEN"))
    whenLine.append(el("span", "chip", e.layer === "single" ? `Single ${e.label} · ${e.scope === "phase" ? `阶段 ${e.phaseId}` : "global"}` : `General · ${e.scope === "phase" ? `阶段 ${e.phaseId}` : "global"}`))
    whenLine.append(el("span", "chip cat-process", `priority ${e.rule.priority}`))
    for (const c of e.rule.when ?? []) whenLine.append(chipFor(fmt, c))
    if (!(e.rule.when ?? []).length) whenLine.append(el("span", "chip cat-process", "恒真"))
    card.append(whenLine)
    const thenLine = el("div", "rule-line")
    thenLine.append(el("span", "kw", "THEN"))
    const a = fmt.action(e.rule.then)
    thenLine.append(actionNode(a))
    if (a.target) thenLine.append(el("span", "mod", a.target))
    for (const m of a.mods) thenLine.append(el("span", "mod", m))
    card.append(thenLine)
    if (e.rule.reason) card.append(el("p", "reason", e.rule.reason))
    if (shadowed.has(i)) {
      const si = shadowed.get(i)
      card.append(el("p", "shadow-note", `静态不可达：第 ${si + 1} 条（priority ${entries[si]?.rule?.priority}）的条件是它的子集，前序已命中。`))
    }
    row.append(idx, card)
    chain.append(row)
  })
  box.append(chain)
  if (shadowed.size) {
    box.append(el("div", "subblock", `组合链静态遮蔽 ${shadowed.size} 处（在合并后的真实次序上判定）。`))
  }
  return box
}

/* ────────────────────────── 面板渲染 ────────────────────────── */

async function renderMain() {
  const ds = state.data
  const main = $("main")
  if (!ds) return
  clear(main)
  // 实战证据是总览的「实战胜率 / 局数」列与规则卡命中徽章的共同数据源，先备好
  await loadEvidence()
  // L1 批次的对局读数 + 反思产物（①e / ①f）：缺文件静默降级，不阻断任何既有渲染
  await loadBatchReadings()

  if (state.view === "overview") {
    main.append(renderOverview(ds))
    return
  }

  if (state.view === "v3") {
    if (ds.v3) main.append(renderV3Dashboard(ds))
    else main.append(el("div", "error", "当前数据集不是 V3 / V3-Me 演化管线产物。"))
    return
  }

  const tree = findTree(ds, state.sel)
  if (!tree) {
    main.append(el("div", "error", "未找到匹配的决策树，请检查上方选择。"))
    return
  }

  if (state.view === "timeline") {
    main.append(await renderTimeline(ds, tree))
    applyFilter()
    return
  }

  if (state.view === "flow") {
    const primaryPlan = await loadPlan(tree.relPath)
    let other = null
    if (state.compareTo?.startsWith("form:") || state.compareTo?.startsWith("unit:")) {
      const key = state.compareTo.slice(state.compareTo.indexOf(":") + 1)
      other = treesOf(ds).find((x) => x.key === key) ?? null
    } else if (state.compareTo && state.compareTo !== tree.model) {
      other = findTreeOf(ds, tree, { model: state.compareTo }) ?? null
    }
    const baseOf = async (t) => {
      if (!state.diffOn) return { diffBase: null, diffBasePlan: null }
      const bt = findBaseTree(ds, t)
      const bp = bt ? await loadPlan(bt.relPath) : null
      return { diffBase: bt, diffBasePlan: bp }
    }
    if (other) {
      const otherPlan = await loadPlan(other.relPath)
      const leftDiff = await baseOf(tree)
      const split = el("div", "flow-split")
      split.append(
        renderFlowView(ds, tree, primaryPlan, {
          ...leftDiff,
          paneLabel: "基准（左）",
        }),
        renderFlowView(ds, other, otherPlan, {
          diffBase: tree,
          diffBasePlan: primaryPlan,
          crossCompare: true,
          paneLabel: "对比（右 ← 左）",
          onExitCompare: () => {
            state.compareTo = ""
            syncControls()
            updateHash()
            void renderMain()
          },
        }),
      )
      main.append(split)
    } else {
      const singleDiff = await baseOf(tree)
      main.append(renderFlowView(ds, tree, primaryPlan, singleDiff))
    }
    applyFilter()
    return
  }

  const panes = el("div", `panes${state.compareTo ? " split" : ""}`)
  const build = async (t, compareMode, primary = null) => {
    const card = el("div", "tree")
    if (t.imported) card.append(renderImportBanner(t))
    const plan = await loadPlan(t.relPath)

    // 基准代：baseMode=auto 时自动取 r(N-1)（「从 r1 开始标记变动」），r0 无基准。
    // 并排对比时基准换成**左窗格那棵树**——于是「off vs on」「V1 vs V2」的差异
    // 就在右窗格顶部按同一套口径摊开（这正是跨单元/跨形态实验真正要比的东西）。
    let diffBasePlan = null
    let diffBaseTree = null
    if (state.diffOn && compareMode && primary) {
      diffBaseTree = primary.tree
      diffBasePlan = primary.plan
    } else if (state.diffOn && !compareMode) {
      diffBaseTree = findBaseTree(ds, t)
      if (diffBaseTree) diffBasePlan = await loadPlan(diffBaseTree.relPath)
    }
    renderTree(card, state.fmt, plan, t, { diffBase: diffBaseTree, diffBasePlan, crossCompare: compareMode && Boolean(primary) })

    // 执行期组合链：Single 层整体前置 + General 层（层主序优先于 priority）
    if (t.layer === "single") {
      const genTree = treesOf(ds).find(
        (x) => x.model === t.model && x.unit === t.unit && x.layer === "general" && x.gen === t.gen,
      )
      if (genTree) {
        const generalPlan = await loadPlan(genTree.relPath)
        const entries = [
          ...sortLayerChain(plan).map((e) => ({ ...e, layer: "single", label: t.label })),
          ...sortLayerChain(generalPlan).map((e) => ({ ...e, layer: "general", label: null })),
        ]
        const secCombined = sec("⑦ 执行期组合链（Single 前置 + General）", `${entries.length} 条 · 点开看真实求值次序`, false)
        secCombined.__body.append(renderCombined(state.fmt, entries))
        card.append(secCombined)
      }
    }
    return card
  }

  const primaryPlan = await loadPlan(tree.relPath)
  panes.append(await build(tree, false, null))
  const primary = { tree, plan: primaryPlan }
  // 并排对比三种口径（都带「左 → 右」的差异面板）：
  //   `form:<treeKey>` —— 同代另一**形态**（V1 ↔ V2），mesh-v2-* 实验的核心对照
  //   `unit:<treeKey>` —— 同代同层的**兄弟单元**（off vs on、各卡组、各侧位）
  //   `<model>`        —— 同代另一个**模型**（锦标赛的模型对照）
  let other = null
  if (state.compareTo?.startsWith("form:") || state.compareTo?.startsWith("unit:")) {
    const key = state.compareTo.slice(state.compareTo.indexOf(":") + 1)
    other = treesOf(ds).find((x) => x.key === key) ?? null
  } else if (state.compareTo && state.compareTo !== tree.model) {
    other = findTreeOf(ds, tree, { model: state.compareTo }) ?? null
  }
  if (other) panes.append(await build(other, true, primary))
  main.append(panes)
  applyFilter()
}

/* ────────────────────────── 代际时间线 ────────────────────────── */

/**
 * 代际时间线：把当前 (模型/卡组/层) 的 r0 → r1 → … → rN 逐代差异串成一条链，
 * 每一步一个折叠块，集中回答「这一代到底改了什么、累积下来变成什么样」。
 * 选中的那一代默认展开，其余收起。
 */
async function renderTimeline(ds, tree) {
  const fmt = state.fmt
  const ctx = { model: tree.model, unit: tree.unit, layer: tree.layer, label: tree.label }
  const gens = gensOfContext(ds, ctx)
  const wrap = el("div")

  const head = el("div", "tree")
  const bar = el("div", "tree-head")
  const title = el("div", "tree-title")
  title.append(document.createTextNode(`代际时间线 · ${tree.model} · ${unitLabelOf(ds, tree.model, tree.unit, tree)} · `))
  title.append(el("span", null, layerLabel(tree.layer, tree.label, tree)))
  bar.append(title)
  bar.append(badge(gens.join(" → "), "gen"))
  const model = ds.models.find((m) => m.id === tree.model)
  const r = ds.ratings?.byModel?.[`${tree.model}@${tree.gen}`]
  if (r) bar.append(badge(`当前代 Elo ${r.mu.toFixed(0)}`))
  head.append(bar)
  const meta = el("div", "meta")
  const addMeta = (k, v) => {
    const d = el("div")
    d.append(el("span", "k", k), el("span", "v", String(v)))
    meta.append(d)
  }
  addMeta("单元", unitLabelOf(ds, tree.model, tree.unit, tree))
  addMeta("版本目录", model?.versions?.[0] ?? "—")
  addMeta("层", layerLabel(tree.layer, tree.label, tree))
  addMeta("代际", `${gens.length} 代（${gens.join(", ")}）`)
  addMeta("读法", "每步 = 上一代 → 本代；计数只统计规则链，开局变动单独列出")
  head.append(meta)
  wrap.append(head)

  const loaded = new Map()
  for (const g of gens) {
    const t = findTreeOf(ds, tree, { gen: g })
    if (t) loaded.set(g, { tree: t, plan: await loadPlan(t.relPath) })
  }

  let prev = null
  for (const g of gens) {
    const cur = loaded.get(g)
    if (!cur) continue
    const step = el("div", `tree timeline-step${g === tree.gen ? " is-current" : ""}`)
    const sbar = el("div", "tree-head")
    const stitle = el("div", "tree-title")
    stitle.append(document.createTextNode(prev ? `${prev.tree.gen} → ${g}` : `${g} · 起点`))
    sbar.append(stitle)
    sbar.append(badge(g, "gen"))
    sbar.append(kvBadge("规则", cur.tree.summary.counts.rules))
    sbar.append(kvBadge("条件", cur.tree.summary.counts.conditions))
    const rs = ds.ratings?.byModel?.[`${tree.model}@${g}`]
    if (rs) sbar.append(badge(`${rs.wins}胜${rs.losses}负${rs.draws}平`))
    const stepDelta = prev ? diffPlans(prev.plan, cur.plan) : null
    if (stepDelta) sbar.append(changeCountsRow(stepDelta.totals, { compact: true }))
    step.append(sbar)

    if (stepDelta) {
      const section = sec("变更明细", `对比 ${prev.tree.gen}`, true)
      section.__body.append(renderDeltaBody(fmt, stepDelta, prev.plan, cur.plan, { allGroups: true }))
      step.append(section)
      const stat = el("div", "change-tools")
      const only2 = el("button", "fchip", "在决策树视图中打开")
      only2.addEventListener("click", () => selectTree(cur.tree))
      stat.append(only2)
      if (cur.tree.stats && prev.tree.stats) {
        for (const d of statsDelta(prev.tree.stats, cur.tree.stats)) {
          const item = el("span", `delta-item ${d.direction}`)
          item.append(el("b", null, `${d.label} `), document.createTextNode(d.text))
          stat.append(item)
        }
      }
      step.append(stat)
    } else {
      step.append(el("div", "muted timeline-note", "首代（r0）没有上一代可比；从 r1 起的每一步变动都会标在这里。"))
    }
    wrap.append(step)
    prev = cur
  }
  return wrap
}

/* ────────────────────────── 总览 ────────────────────────── */

const OV_COLUMNS = [
  { id: "model", label: "模型" },
  { id: "unit", label: "卡组" },
  { id: "layer", label: "层" },
  { id: "gen", label: "代" },
  { id: "form", label: "形态" },
  { id: "rules", label: "规则", num: true },
  { id: "conds", label: "条件", num: true },
  { id: "phases", label: "阶段", num: true },
  { id: "intents", label: "意图", num: true },
  { id: "hitWin", label: "实战胜率", num: true },
  { id: "hitGames", label: "实战局数", num: true },
  { id: "cloneCov", label: "克隆覆盖", num: true },
  { id: "delta", label: "Δ规则", num: true },
  { id: "changed", label: "变动项", num: true },
  { id: "mix", label: "动作构成" },
  { id: "win", label: "自估胜率", num: true },
  { id: "elo", label: "Elo", num: true },
  { id: "record", label: "战绩" },
  { id: "fallback", label: "兜底" },
]

let ovSort = { id: "model", dir: 1 }

function ovRows(ds) {
  const byKey = new Map()
  for (const t of treesOf(ds)) byKey.set(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}|${t.gen}`, t)
  return treesOf(ds).map((t) => {
    const prev = byKey.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}|${`r${t.genNum - 1}`}`)
    const s = t.summary
    const r = ds.ratings?.byModel?.[`${t.model}@${t.gen}`]
    return {
      tree: t,
      model: t.model,
      unit: t.unit,
      layer: t.layer === "general" ? `General${t.label ? ` ${t.label}` : ""}` : `Single ${t.label ?? ""}`.trim(),
      gen: t.gen,
      form: t.form ?? "V1",
      rules: s.counts.rules,
      conds: s.counts.conditions,
      phases: s.counts.phases,
      intents: s.counts.intents ?? 0,
      hitWin: evidenceOf(t)?.winRate ?? null,
      hitGames: evidenceOf(t)?.games ?? null,
      cloneCov: cloneCoverageRate(t.stats),
      delta: prev ? s.counts.rules - prev.summary.counts.rules : null,
      change: t.changeSummary ?? null,
      changed: t.changeSummary ? t.changeSummary.changed : null,
      mix: s.actionMix,
      win: s.predictions.winRateEstimate,
      elo: r?.mu ?? null,
      record: r ? `${r.wins}-${r.losses}-${r.draws}` : null,
      fallback: s.fallback,
    }
  })
}

function mixBar(mix) {
  const total = Object.values(mix ?? {}).reduce((a, b) => a + b, 0) || 1
  const bar = el("span", "minibar")
  const order = ["useSkill", "playCard", "switchActive", "elementalTuning", "declareEnd"]
  for (const k of order) {
    const n = mix?.[k] ?? 0
    if (!n) continue
    const i = el("i")
    i.style.width = `${(n / total) * 100}%`
    i.style.background = `var(--act-${({ useSkill: "skill", playCard: "card", switchActive: "switch", declareEnd: "end", elementalTuning: "tune" })[k]})`
    i.title = `${ACTION_CN[k]} ×${n}`
    bar.append(i)
  }
  return bar
}

function renderOverview(ds) {
  const wrap = el("div")
  if (ds.v3) {
    const vTitle = ds.v3.hasV4 ? "V3 / V4" : "V3 / V3-Me"
    const banner = el("div", "v3-banner")
    const left = el("div")
    left.append(el("div", "v3-banner-text", `本数据集为 ${vTitle} 演化实验（${ds.v3.arms?.length ?? 0} 臂 · ${treesOf(ds).length} 棵树）`))
    left.append(
      el(
        "div",
        "v3-banner-sub",
        ds.v3.heldout?.executed
          ? `含后冻结 H 池 ${ds.v3.heldout.completedGames} 局等预算轨迹、6 组 Bootstrap 配对区间与 MetaInsight`
          : ds.v3.v4Analysis
            ? `含单线快慢环 / 种群谱系与 ${ds.v3.v4Analysis.dir} 配对复测/成本分析`
            : "含单线快慢环 / 种群谱系、采纳闸与自主中间指标总览",
      ),
    )
    const btn = el("button", "btn is-on", `打开 ${vTitle} 演化总览 →`)
    btn.type = "button"
    btn.addEventListener("click", () => {
      state.view = "v3"
      for (const x of document.querySelectorAll(".seg-btn")) x.classList.toggle("is-on", x.dataset.view === "v3")
      updateHash()
      void renderMain()
    })
    banner.append(left, btn)
    wrap.append(banner)
  }
  const bar = el("div", "ov-toolbar")
  bar.append(el("div", "ov-title", `总览 · ${ds.id}`))
  bar.append(el("div", "muted", `${treesOf(ds).length} 棵决策树 · 代际 ${ds.generations.join(" / ")} · 点击任意行进入决策树视图`))
  wrap.append(bar)

  // 代际演进矩阵：行 = 模型×卡组×层，列 = 代
  const gens = ds.generations
  const groups = new Map()
  for (const t of treesOf(ds)) {
    const gk = `${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`
    if (!groups.has(gk)) groups.set(gk, [])
    groups.get(gk).push(t)
  }
  const mwrap = el("div", "ov-wrap")
  const mtab = el("table", "ov")
  const mhead = el("thead")
  const htr = el("tr")
  htr.append(el("th", null, "模型"), el("th", null, "卡组"), el("th", null, "层"))
  for (const g of gens) htr.append(el("th", null, g))
  mhead.append(htr)
  mtab.append(mhead)
  const mtb = el("tbody")
  for (const [gk, list] of [...groups.entries()].sort()) {
    const t0 = list[0]
    const tr = el("tr")
    tr.append(
      el("td", null, t0.model),
      el("td", null, unitLabelOf(ds, t0.model, t0.unit, t0)),
      el("td", null, layerLabel(t0.layer, t0.label, t0)),
    )
    const byGen = new Map(list.map((t) => [t.gen, t]))
    let prev = null
    for (const g of gens) {
      const t = byGen.get(g)
      if (!t) { tr.append(el("td", "muted", "—")); continue }
      const td = el("td", "num")
      const d = prev ? t.summary.counts.rules - prev.summary.counts.rules : null
      td.append(document.createTextNode(String(t.summary.counts.rules)))
      if (d != null && d !== 0) {
        const s = el("span", d > 0 ? "delta-up" : "delta-down", ` ${d > 0 ? "+" : ""}${d}`)
        td.append(s)
      }
      td.title = `${t.relPath}\nplanId=${t.summary.planId}`
      td.style.cursor = "pointer"
      td.addEventListener("click", () => selectTree(t))
      tr.append(td)
      prev = t
    }
    mtb.append(tr)
  }
  mtab.append(mtb)
  mwrap.append(mtab)
  wrap.append(el("div", "ov-title", "代际演进矩阵（格内 = 全局规则条数，Δ 相对上一代）"))
  wrap.append(mwrap)
  wrap.append(el("div", "muted", "\u00a0"))

  // 明细表
  const rows = ovRows(ds)
  const cmp = (a, b) => {
    const va = a[ovSort.id]
    const vb = b[ovSort.id]
    if (va == null && vb == null) return 0
    if (va == null) return 1
    if (vb == null) return -1
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * ovSort.dir
    return String(va).localeCompare(String(vb)) * ovSort.dir
  }
  rows.sort(cmp)

  const wrap2 = el("div", "ov-wrap")
  const table = el("table", "ov")
  const thead = el("thead")
  const tr = el("tr")
  for (const c of OV_COLUMNS) {
    const th = el("th", null, c.label + (ovSort.id === c.id ? (ovSort.dir > 0 ? " ▲" : " ▼") : ""))
    th.addEventListener("click", () => {
      ovSort = { id: c.id, dir: ovSort.id === c.id ? -ovSort.dir : 1 }
      const sc = window.scrollY
      void renderMain().then(() => window.scrollTo({ top: sc }))
    })
    tr.append(th)
  }
  thead.append(tr)
  table.append(thead)
  const tbody = el("tbody")
  for (const r of rows) {
    const tr2 = el("tr")
    tr2.append(el("td", null, r.model))
    tr2.append(el("td", null, unitLabelOf(ds, r.model, r.unit, r.tree)))
    tr2.append(el("td", null, r.layer))
    tr2.append(el("td", null, r.gen))
    const formTd = el("td")
    formTd.append(el("span", `nav-form nav-form-${String(r.form).toLowerCase()}`, r.form))
    if (r.form === "V2") formTd.title = "GamePlanV2：intents 意图网 + 全局规则链"
    tr2.append(formTd)
    tr2.append(el("td", "num", String(r.rules)))
    tr2.append(el("td", "num", String(r.conds)))
    tr2.append(el("td", "num", String(r.phases)))
    tr2.append(el("td", "num", r.intents ? String(r.intents) : "—"))
    tr2.append(el("td", "num", r.hitWin == null ? "—" : `${(r.hitWin * 100).toFixed(0)}%`))
    tr2.append(el("td", "num", r.hitGames == null ? "—" : String(r.hitGames)))
    const cloneTd = el("td", "num")
    const cloneNode = cloneBadgeNode(r.tree.stats)
    if (cloneNode) cloneTd.append(cloneNode)
    else cloneTd.textContent = "—"
    tr2.append(cloneTd)
    const td = el("td", "num")
    if (r.delta != null) {
      td.textContent = `${r.delta > 0 ? "+" : ""}${r.delta}`
      td.className = `num ${r.delta > 0 ? "delta-up" : r.delta < 0 ? "delta-down" : ""}`
    } else td.textContent = "—"
    tr2.append(td)
    const chTd = el("td", "num")
    if (r.change) {
      const { added: a, modified: mo, removed: rm, reason: rs, priority: pr, changed } = r.change
      if (changed === 0) chTd.append(el("span", "muted", "无变动"))
      else {
        if (a) chTd.append(el("span", "delta-up", `+${a}`))
        if (mo) chTd.append(el("span", "chg-mod", ` ~${mo}`))
        if (rm) chTd.append(el("span", "delta-down", ` −${rm}`))
        if (rs) chTd.append(el("span", "chg-rsn", ` ✎${rs}`))
        if (pr) chTd.append(el("span", "chg-pri", ` ≠${pr}`))
      }
      chTd.title = `对比 ${r.change.base}：新增 ${a} · 修改 ${mo} · 删除 ${rm} · 仅理由 ${rs} · 仅 priority ${pr}${r.change.openingChanged ? ` · 开局变动 ${r.change.openingChanged}` : ""}`
    } else {
      chTd.append(el("span", "muted", "—"))
      chTd.title = "首代（r0）无上一代可比"
    }
    tr2.append(chTd)
    const mixTd = el("td")
    mixTd.append(mixBar(r.mix))
    tr2.append(mixTd)
    tr2.append(el("td", "num", r.win == null ? "—" : `${(r.win * 100).toFixed(0)}%`))
    tr2.append(el("td", "num", r.elo == null ? "—" : r.elo.toFixed(0)))
    tr2.append(el("td", null, r.record ?? "—"))
    tr2.append(el("td", null, r.fallback ?? "—"))
    tr2.addEventListener("click", () => selectTree(r.tree))
    tbody.append(tr2)
  }
  table.append(tbody)
  wrap2.append(table)
  wrap.append(el("div", "ov-title", "明细表（点表头排序）"))
  wrap.append(wrap2)

  // 数据集级冗余聚合：每桶（模型 × 卡组 × 层）一行，主要指标合计/均值
  wrap.append(renderStatsAggregate(ds))
  // 数据集级测量读数：报告清单 + plan-iterate 编排器的逐轮读数
  wrap.append(renderDatasetReadings(ds))
  return wrap
}

/**
 * 数据集级测量读数（总览页）：
 * - 报告清单：本数据集下找到的 arena / gate / select 报告 + 能连上的树数；
 * - plan-iterate 逐轮读数：**anchor 模式没有 planId/planFile**，逐臂按 `<model>|<arm>`
 *   聚合了全部卡组（不是逐树的读数），故只能挂数据集级——这里如实标注。
 */
function renderDatasetReadings(ds) {
  const wrap = el("div")
  const reports = ds.readingReports ?? []
  const iterate = ds.iterateReadings ?? []
  if (!reports.length && !iterate.length) return wrap
  wrap.append(el("div", "ov-title", "测量读数（protocol v3 家族 · plan:arena / plan:gate / plan:select / plan-iterate）"))

  if (iterate.length) {
    for (const it of iterate) {
      const box = el("div", "subblock")
      const h = el("h4")
      h.append(document.createTextNode(`迭代编排器（plan-iterate · ${it.mode}）`), el("span", "tag", it.path))
      box.append(h)
      const meta = el("div", "opening-row")
      meta.append(el("span", "chip cat-process", `${it.rounds ?? "—"} 轮`))
      if (it.seed != null) meta.append(el("span", "chip cat-process", `seed ${it.seed}`))
      if (it.perPlanJoinable === false) {
        const c = el("span", "rbadge warn", "读数不可逐树连接")
        c.title = "anchor 模式的 rounds_reading 按 `<model>|<arm>` 聚合了全部卡组，报告里没有 planId/planFile ⇒ 只能数据集级显示"
        meta.append(c)
      }
      box.append(meta)
      const rounds = Object.keys(it.perArm ?? {}).sort((a, b) => Number(a) - Number(b))
      if (rounds.length) {
        const table = el("table", "ov")
        const thead = el("thead")
        const htr = el("tr")
        htr.append(el("th", null, "轮"), el("th", null, "臂（模型|手臂）"), el("th", null, "覆盖率"), el("th", null, "兜底率"), el("th", null, "平均轮数"), el("th", null, "批数"))
        thead.append(htr)
        table.append(thead)
        const tbody = el("tbody")
        for (const r of rounds) {
          for (const [arm, v] of Object.entries(it.perArm[r] ?? {}).sort()) {
            const tr = el("tr")
            tr.append(el("td", null, `r${r}`))
            tr.append(el("td", null, arm))
            tr.append(el("td", "num", v.coverage == null ? "—" : `${(v.coverage * 100).toFixed(1)}%`))
            tr.append(el("td", "num", v.fallbackRate == null ? "—" : `${(v.fallbackRate * 100).toFixed(1)}%`))
            tr.append(el("td", "num", v.avgRounds == null ? "—" : v.avgRounds.toFixed(2)))
            tr.append(el("td", "num", String(v.batches ?? "—")))
            tbody.append(tr)
          }
        }
        table.append(tbody)
        const boxWrap = el("div", "ov-wrap")
        boxWrap.append(table)
        box.append(boxWrap)
      }
      // 臂对臂胜负（anchor 模式每轮的 2×2）
      const ava = Object.entries(it.armVsArm ?? {}).filter(([, v]) => v)
      if (ava.length) {
        const line = el("div", "opening-row")
        line.append(el("span", "kw", "臂对臂"))
        for (const r of Object.keys(it.armVsArm).sort((a, b) => Number(a) - Number(b))) {
          for (const [model, v] of Object.entries(it.armVsArm[r] ?? {})) {
            line.append(el("span", "chip cat-board", `r${r} ${model}: ${v.win ?? 0}胜${v.loss ?? 0}负${v.draw ?? 0}平`))
          }
        }
        box.append(line)
      }
      if (it.failures?.length) {
        box.append(el("div", "muted", `失败留痕 ${it.failures.length} 条：${it.failures.slice(0, 6).map((f) => (typeof f === "string" ? f : JSON.stringify(f))).join("、")}`))
      }
      wrap.append(box)
    }
  }

  if (reports.length) {
    const table = el("table", "ov")
    const thead = el("thead")
    const htr = el("tr")
    htr.append(el("th", null, "报告"), el("th", null, "类型"), el("th", null, "可连接的树"), el("th", null, "备注"))
    thead.append(htr)
    table.append(thead)
    const tbody = el("tbody")
    for (const r of reports) {
      const tr = el("tr")
      tr.append(el("td", null, r.path))
      tr.append(el("td", null, r.kind))
      tr.append(el("td", "num", String(r.entries ?? 0)))
      const notes = []
      if (r.kind === "arena") {
        if (r.tieMode) notes.push(`tieMode ${r.tieMode}`)
        if (r.achieved?.maxMde80Pp != null) notes.push(`achieved MDE80 ${Number(r.achieved.maxMde80Pp).toFixed(1)}pp`)
      }
      if (r.kind === "gate" && r.version) notes.push(r.version)
      if (r.kind === "select" && r.params?.minCasts != null) notes.push(`minCasts ${r.params.minCasts}`)
      tr.append(el("td", "muted", notes.join(" · ")))
      tbody.append(tr)
    }
    table.append(tbody)
    const box = el("div", "ov-wrap")
    box.append(table)
    wrap.append(box)
    wrap.append(
      el(
        "div",
        "muted",
        "「可连接的树」= 报告里 planId 命中本数据集树的数量。「报告与树是两份独立 JSON，唯一机械联系是 planId」——树改了报告没重跑就会对不上（内容 hash 变了）。arena 的 pp 读数若来自 2026-09-19 勘误前的产物，逐树读数组会按 deltaLogit/seLogit 现算全尺度值并标注。",
      ),
    )
  }
  return wrap
}

/** 数据集级冗余聚合表（数据来自 manifest 每棵树的 stats，纯前端汇总） */
function renderStatsAggregate(ds) {
  const wrap = el("div")
  const rows = aggregateStats(treesOf(ds))
  const head = el("div", "ov-title", "冗余模式聚合（每桶 = 模型 × 卡组 × 层，跨代合计；克隆覆盖 / 字符每规则为均值）")
  wrap.append(head)
  if (!rows.length) {
    wrap.append(el("div", "muted", "（本数据集没有统计：索引可能由 --no-stats 生成，或桥接脚本失败）"))
    return wrap
  }
  const box = el("div", "ov-wrap")
  const table = el("table", "ov")
  const cols = ["模型", "卡组", "层", "树", "规则", "跨scope副本", "子集对", "克隆覆盖", "最大家族", "id冗余", "骰子闸", "mulligan", "reason字符", "字符/规则"]
  const thead = el("thead")
  const htr = el("tr")
  for (const c of cols) htr.append(el("th", null, c))
  thead.append(htr)
  table.append(thead)
  const tbody = el("tbody")
  for (const g of rows) {
    const tr = el("tr")
    tr.append(el("td", null, g.model))
    tr.append(el("td", null, `卡组 ${g.unit}`))
    tr.append(el("td", null, g.layer === "general" ? "General" : `Single ${g.label}`))
    tr.append(el("td", "num", String(g.trees)))
    tr.append(el("td", "num", String(g.rules)))
    tr.append(el("td", "num", String(g.crossScopeExtra)))
    tr.append(el("td", "num", String(g.subsetPairs)))
    const ctd = el("td", "num")
    if (g.cloneCoverageRate === null) ctd.textContent = "—"
    else ctd.append(cloneBadgeNode({ rules: g.rules, cloneCoveredRules: g.cloneCoveredRules }))
    tr.append(ctd)
    tr.append(el("td", "num", String(g.cloneMaxSize)))
    tr.append(el("td", "num", String(g.idRedundancy)))
    tr.append(el("td", "num", String(g.diceGate)))
    tr.append(el("td", "num", String(g.mulliganBoilerplate)))
    tr.append(el("td", "num", String(g.reasonChars)))
    tr.append(el("td", "num", g.charsPerRule === null ? "—" : g.charsPerRule.toFixed(1)))
    tbody.append(tr)
  }
  table.append(tbody)
  box.append(table)
  wrap.append(box)
  return wrap
}

/* ────────────────────────── V3 / V3-Me 演化总览 ────────────────────────── */

const V3_ARM_COLORS = {
  "v3-mental": "#6b7a8f",
  "v3-tool": "#2b8fd4",
  "v3-me-mental": "#25945a",
  "v3-me-tool": "#7052f5",
}

const V3_OP_LABEL = {
  author: "起草",
  crossover: "杂交",
  mutate: "变异",
  "meta-inject": "ME 注入",
  "singles-refresh": "Single 刷新",
}

function v3ArmColor(armName, idx = 0) {
  if (V3_ARM_COLORS[armName]) return V3_ARM_COLORS[armName]
  const palette = ["#25945a", "#2b8fd4", "#7052f5", "#c98a12", "#d9483f"]
  return palette[idx % palette.length]
}

function v3RenderTrajectorySvg(heldout, arms, xAxis) {
  const rows = (heldout?.rows ?? []).filter((r) => r && r.heldout && typeof r.heldout.winRate === "number")
  if (!rows.length) return null
  const byArm = new Map()
  for (const r of rows) {
    if (!byArm.has(r.arm)) byArm.set(r.arm, [])
    byArm.get(r.arm).push(r)
  }
  const armNames = arms.map((a) => a.arm).filter((a) => byArm.has(a))
  for (const a of byArm.keys()) if (!armNames.includes(a)) armNames.push(a)

  const W = 760
  const H = 260
  const pad = { l: 52, r: 22, t: 18, b: 36 }
  const pw = W - pad.l - pad.r
  const ph = H - pad.t - pad.b

  const xVals = rows.map((r) => Number(r[xAxis] ?? 0))
  const xMin = 0
  const xMax = Math.max(1, ...xVals) * 1.05
  const yMin = 0.35
  const yMax = 0.9

  const sx = (v) => pad.l + ((v - xMin) / (xMax - xMin)) * pw
  const sy = (v) => pad.t + (1 - Math.max(0, Math.min(1, (v - yMin) / (yMax - yMin)))) * ph

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "v3-traj-svg" })

  // Y 网格线
  for (const pct of [40, 50, 60, 70, 80]) {
    const y = sy(pct / 100)
    svg.append(svgEl("line", { x1: pad.l, y1: y, x2: W - pad.r, y2: y, stroke: "var(--line)", "stroke-dasharray": pct === 50 ? "4 3" : "2 3" }))
    const lbl = svgEl("text", { x: pad.l - 6, y: y + 3, "text-anchor": "end", fill: "var(--fg-faint)", "font-size": 10, "font-family": "var(--mono)" })
    lbl.textContent = `${pct}%`
    svg.append(lbl)
  }

  // X 刻度
  for (let i = 0; i <= 4; i++) {
    const val = (xMax * i) / 4
    const x = sx(val)
    svg.append(svgEl("line", { x1: x, y1: pad.t, x2: x, y2: H - pad.b, stroke: "var(--line)", "stroke-opacity": 0.45 }))
    const lbl = svgEl("text", { x, y: H - 12, "text-anchor": "middle", fill: "var(--fg-faint)", "font-size": 10, "font-family": "var(--mono)" })
    lbl.textContent = xAxis === "cumulativeTokens" ? `${(val / 1e6).toFixed(1)}M` : `${Math.round(val)}`
    svg.append(lbl)
  }

  armNames.forEach((arm, idx) => {
    const pts = byArm.get(arm).slice().sort((a, b) => (a[xAxis] ?? 0) - (b[xAxis] ?? 0))
    const color = v3ArmColor(arm, idx)
    const d = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${sx(p[xAxis] ?? 0).toFixed(1)} ${sy(p.heldout.winRate).toFixed(1)}`).join(" ")
    svg.append(svgEl("path", { d, fill: "none", stroke: color, "stroke-width": 2.2 }))
    for (const p of pts) {
      const cx = sx(p[xAxis] ?? 0)
      const cy = sy(p.heldout.winRate)
      const reused = Boolean(p.reusedHeldoutObservation)
      const dot = svgEl("circle", {
        cx,
        cy,
        r: reused ? 3.8 : 4.8,
        fill: reused ? "var(--bg-elev)" : color,
        stroke: color,
        "stroke-width": 2,
      })
      const t = svgEl("title")
      t.textContent = `${arm} · round ${p.round} · ${(p.heldout.winRate * 100).toFixed(2)}% (${p.heldout.wins}-${p.heldout.losses}-${p.heldout.draws}) · ${p.cumulativeGames} 局 · ${(p.cumulativeTokens ?? 0).toLocaleString()} Token${reused ? " · 行为复用观测" : " · 首次 H 观测"}`
      dot.append(t)
      svg.append(dot)
    }
  })

  return { svg, armNames }
}

function v3ForestSvg(meanDiffPp, lower, upper) {
  const W = 148
  const H = 20
  const minPp = -50
  const maxPp = 50
  const sx = (pp) => 8 + ((Math.max(minPp, Math.min(maxPp, pp)) - minPp) / (maxPp - minPp)) * (W - 16)
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: "v3-ci-svg" })
  const x0 = sx(0)
  svg.append(svgEl("line", { x1: x0, y1: 2, x2: x0, y2: H - 2, stroke: "var(--line-strong)", "stroke-dasharray": "2 2" }))
  const loPp = lower * 100
  const hiPp = upper * 100
  const color = loPp > 0 ? "var(--ok)" : hiPp < 0 ? "var(--bad)" : "var(--fg-dim)"
  svg.append(svgEl("line", { x1: sx(loPp), y1: H / 2, x2: sx(hiPp), y2: H / 2, stroke: color, "stroke-width": 2.2 }))
  svg.append(svgEl("circle", { cx: sx(meanDiffPp), cy: H / 2, r: 3.4, fill: color }))
  return svg
}

function renderV3Dashboard(ds) {
  const v3 = ds.v3
  const wrap = el("div", "v3-dashboard")

  // 1. Hero 实验摘要
  const hero = el("section", "v3-panel v3-hero")
  const hHead = el("div", "v3-panel-head")
  hHead.append(
    el("div", "v3-panel-title", `${v3.hasV4 ? "V3 / V4" : "V3 / V3-Me"} 演化管线总览 · ${v3.comparisonGroup ?? ds.id}`),
    el(
      "div",
      "v3-panel-sub",
      `${v3.model ?? "—"} · ${v3.gameVersion ?? "—"}${v3.comparisonSha256 ? ` · sha256 ${v3.comparisonSha256.slice(0, 12)}` : ""}`,
    ),
  )
  hero.append(hHead)

  const kpis = el("div", "v3-kpi-row")
  const addKpi = (k, v, sub = "") => {
    const c = el("div", "v3-kpi")
    c.append(el("div", "v3-kpi-k", k), el("div", "v3-kpi-v", String(v)))
    if (sub) c.append(el("div", "v3-kpi-sub", sub))
    kpis.append(c)
  }
  const tot = v3.total
  const auth = v3.costAuthorization
  addKpi("臂数量 / 树数", `${v3.arms?.length ?? 0} 臂 / ${treesOf(ds).length} 棵`, v3.arms?.map((a) => a.arm).join(" · "))
  if (tot) {
    addKpi("实跑训练/评级局", `${(tot.games ?? 0).toLocaleString()} 局`, `模型调用 ${tot.callsSettled ?? "?"}/${tot.callsReserved ?? "?"}`)
    addKpi(
      "已结算 Token",
      `${((tot.tokensSettled ?? 0) / 1e6).toFixed(2)}M`,
      tot.tokensUpperBound ? `含未结上界 +${(tot.tokensUpperBound / 1e3).toFixed(0)}k` : "全部已结算",
    )
    addKpi(
      "实际结算 CNY",
      `¥${Number(tot.cnySettledActual ?? tot.cnySpent ?? 0).toFixed(2)}`,
      auth?.totalMaxCny != null ? `总授权 ¥${auth.totalMaxCny}（承诺 ¥${Number(tot.cnyCommittedUpper ?? tot.cnySpent ?? 0).toFixed(2)}）` : "",
    )
  }
  if (v3.heldout?.executed) {
    addKpi(
      "后冻结 H 评估",
      `${v3.heldout.completedGames ?? 0} / ${v3.heldout.scheduleGames ?? 0} 局`,
      `独立观测 ${v3.heldout.uniqueObservations ?? "?"} · 复用 ${v3.heldout.reusedObservations ?? "?"}`,
    )
  }
  if (v3.productionDefaults) {
    const pd = v3.productionDefaults
    addKpi("生产配置", `author=${pd.authorTurns} fast=${pd.fastTurns} rw=${pd.rewriteTurns}`, `CRN=${pd.gamesPerOpponentPerRound}/对手/轮`)
  }
  hero.append(kpis)
  wrap.append(hero)

  // 2. 四臂对比卡片网格
  const armsGrid = el("section", "v3-arms-grid")
  for (const arm of v3.arms ?? []) {
    const card = el("article", `v3-arm-card arm-${arm.arm}`)
    const top = el("div", "v3-arm-top")
    top.append(el("span", "v3-arm-name", arm.arm))
    const tags = el("div", "btn-group")
    if (arm.armVersion === "v4") tags.append(el("span", "badge v4-tag", "V4"))
    tags.append(
      el("span", "badge", arm.armVersion === "v4" ? (arm.pipeline === "population" ? "V4-Me 种群" : "V4 单线") : (arm.pipeline === "population" ? "MeEvo 种群" : "V3 单线")),
      el("span", `badge ${arm.toolMode === "tool" ? "v3-tool" : ""}`, arm.toolMode === "tool" ? "Tool" : "Mental"),
    )
    top.append(tags)
    card.append(top)

    const hArm = arm.heldout
    if (hArm && typeof hArm.winRate === "number") {
      card.append(el("div", "v3-arm-wr", `${(hArm.winRate * 100).toFixed(2)}%`))
      card.append(el("div", "v3-arm-wr-sub", `后冻结 H 总战绩 ${hArm.wins}-${hArm.losses}-${hArm.draws} (${hArm.games} 局)`))
      const bars = el("div", "v3-opp-bars")
      for (const opp of ["train", "pub-a", "pub-b"]) {
        const od = hArm.byOpponent?.[opp]
        if (!od) continue
        const row = el("div", "v3-opp-row")
        row.append(el("span", "v3-opp-lbl", opp))
        const track = el("div", "v3-bar-track")
        const fill = el("div", `v3-bar-fill ${od.winRate >= 0.7 ? "is-high" : od.winRate >= 0.5 ? "is-mid" : "is-low"}`)
        fill.style.width = `${Math.round(od.winRate * 100)}%`
        track.append(fill)
        row.append(track)
        row.append(el("span", "v3-opp-val", `${od.wins}-${od.losses} ${(od.winRate * 100).toFixed(0)}%`))
        bars.append(row)
      }
      card.append(bars)
    } else if (arm.finalV?.byOpponent) {
      const fv = arm.finalV.byOpponent
      card.append(el("div", "v3-arm-wr-sub", `最终评级池 ${arm.finalV.pool ?? "V"}`))
      const bars = el("div", "v3-opp-bars")
      for (const [opp, od] of Object.entries(fv)) {
        const row = el("div", "v3-opp-row")
        row.append(el("span", "v3-opp-lbl", opp))
        const track = el("div", "v3-bar-track")
        const fill = el("div", `v3-bar-fill ${od.winRate >= 0.7 ? "is-high" : od.winRate >= 0.5 ? "is-mid" : "is-low"}`)
        fill.style.width = `${Math.round((od.winRate ?? 0) * 100)}%`
        track.append(fill)
        row.append(track)
        row.append(el("span", "v3-opp-val", `${od.wins}-${od.losses} ${((od.winRate ?? 0) * 100).toFixed(0)}%`))
        bars.append(row)
      }
      card.append(bars)
    }

    const meta = el("div", "v3-arm-meta")
    if (arm.budget) {
      meta.append(
        el("span", "chip", `${arm.budget.games ?? "?"} 局`),
        el("span", "chip", `${arm.budget.callsSettled ?? arm.budget.calls ?? "?"} 次调用`),
        el("span", "chip", `¥${Number(arm.budget.cnySettledActual ?? arm.budget.cnySpent ?? arm.budget.cny ?? 0).toFixed(2)}`),
      )
    }
    if (arm.evolutionChildrenProduced != null) {
      meta.append(el("span", "chip", `子代 ${arm.evolutionChildrenProduced} · 采纳 ${arm.evolutionChildrenAdopted ?? 0}`))
    }
    if (arm.sandbox && arm.toolMode === "tool") {
      meta.append(el("span", "chip cat-board", `沙盒 ${arm.sandbox.accepted}/${arm.sandbox.records} (失败步 ${arm.sandbox.failedSteps ?? 0})`))
    }
    if (arm.runConfig) {
      if (arm.runConfig.schema) meta.append(el("span", "chip v4-tag", arm.runConfig.schema))
      if (arm.runConfig.planFeatures?.length) {
        const fc = el("span", "chip", `特性 ${arm.runConfig.planFeatures.length} 项`)
        fc.title = arm.runConfig.planFeatures.join(", ")
        meta.append(fc)
      }
      if (arm.runConfig.turnSolver && typeof arm.runConfig.turnSolver === "object") {
        const tsSummary = Object.entries(arm.runConfig.turnSolver).filter(([, v]) => v === true).map(([k]) => k).join("+")
        if (tsSummary) meta.append(el("span", "chip cat-process", `turnSolver: ${tsSummary}`))
      }
    }
    card.append(meta)

    const actions = el("div", "v3-arm-actions")
    const pubTree =
      treesOf(ds).find((t) => t.unit === arm.arm && t.layer === "general" && t.v3?.isPublished) ??
      treesOf(ds).find((t) => t.unit === arm.arm && t.layer === "general")
    if (pubTree) {
      const b = el("button", "btn btn-mini is-on", `查看发布 General (${pubTree.gen})`)
      b.type = "button"
      b.addEventListener("click", () => selectTree(pubTree))
      actions.append(b)
    }
    const singleTree = treesOf(ds).find((t) => t.unit === arm.arm && t.layer === "single")
    if (singleTree) {
      const b2 = el("button", "btn btn-mini", `Single (${singleTree.gen})`)
      b2.type = "button"
      b2.addEventListener("click", () => selectTree(singleTree))
      actions.append(b2)
    }
    card.append(actions)
    armsGrid.append(card)
  }
  wrap.append(armsGrid)

  if (v3.v4Analysis) {
    const va = v3.v4Analysis
    const aPanel = el("section", "v3-panel")
    const aHead = el("div", "v3-panel-head")
    aHead.append(
      el("div", "v3-panel-title", `V4 配对复测与成本核验 · ${va.dir}`),
      el("div", "v3-panel-sub", [va.schema, va.scope ? `scope=${va.scope}` : null].filter(Boolean).join(" · ") || "独立分析产物"),
    )
    aPanel.append(aHead)
    const aKpis = el("div", "v3-kpi-row")
    const pushAKpi = (k, v, sub = "") => {
      const c = el("div", "v3-kpi")
      c.append(el("div", "v3-kpi-k", k), el("div", "v3-kpi-v", String(v)))
      if (sub) c.append(el("div", "v3-kpi-sub", sub))
      aKpis.append(c)
    }
    if (va.pairedOverall && typeof va.pairedOverall === "object") {
      for (const repoKey of ["01", "02"]) {
        const r = va.pairedOverall[repoKey]
        if (!r || typeof r !== "object") continue
        const deltaPp = r.delta != null ? `${r.delta >= 0 ? "+" : ""}${(r.delta * 100).toFixed(1)} pp` : "—"
        const ci = Array.isArray(r.interval95) ? `[${(r.interval95[0] * 100).toFixed(1)}, ${(r.interval95[1] * 100).toFixed(1)}] pp` : ""
        pushAKpi(
          `仓库 ${repoKey} (V4 − V3)`,
          deltaPp,
          `V3 ${(r.v3?.rate * 100).toFixed(1)}% · V4 ${(r.v4?.rate * 100).toFixed(1)}%${ci ? ` · ${ci}` : ""}`,
        )
      }
      if (va.pairedOverall.changeInV4MinusV3 != null) {
        const chg = va.pairedOverall.changeInV4MinusV3
        const ci = Array.isArray(va.pairedOverall.exactBlockBootstrapChangeInterval95)
          ? `[${(va.pairedOverall.exactBlockBootstrapChangeInterval95[0] * 100).toFixed(1)}, ${(va.pairedOverall.exactBlockBootstrapChangeInterval95[1] * 100).toFixed(1)}] pp`
          : ""
        pushAKpi("仓间差 Δ(02−01)", `${chg >= 0 ? "+" : ""}${(chg * 100).toFixed(1)} pp`, ci ? `95% CI ${ci}` : "")
      }
    }
    if (va.pairCost && typeof va.pairCost === "object") {
      const pc = va.pairCost
      if (pc.settledFromKnownUsageCny != null) {
        pushAKpi(
          "账本已结算 / 上限",
          `¥${Number(pc.settledFromKnownUsageCny).toFixed(2)}`,
          pc.lightCapCny != null ? `committed ¥${Number(pc.committedCny ?? 0).toFixed(2)} · cap ¥${pc.lightCapCny}` : "",
        )
      }
      const lt = pc.ledgerTotals
      const cacheRate = pc.observed?.weightedCacheRateOnKnownSplits?.value
      if (lt) {
        pushAKpi(
          "调用与缓存命中",
          `${lt.callsSettled ?? "?"}/${lt.callsReserved ?? "?"} 次`,
          `${((lt.tokensSettled ?? 0) / 1e6).toFixed(2)}M tok${cacheRate != null ? ` · cache ${(cacheRate * 100).toFixed(1)}%` : ""}`,
        )
      }
    }
    if (aKpis.childNodes.length) {
      aPanel.append(aKpis)
      wrap.append(aPanel)
    }
  }

  // 3. 等预算后冻结 H 胜率轨迹
  if (v3.heldout?.rows?.length) {
    const tPanel = el("section", "v3-panel")
    const tHead = el("div", "v3-panel-head")
    tHead.append(
      el("div", "v3-panel-title", "等预算后冻结 H 池胜率轨迹"),
      el("div", "v3-panel-sub", "实心圆 = 首次 H 观测 · 空心圆 = 行为复用观测（不重复计独立样本）"),
    )
    const axisSeg = el("div", "seg")
    for (const [ax, lbl] of [["cumulativeGames", "按累计对局数"], ["cumulativeTokens", "按累计 Token"]]) {
      const b = el("button", `seg-btn${state.v3TrajAxis === ax ? " is-on" : ""}`, lbl)
      b.type = "button"
      b.addEventListener("click", () => {
        state.v3TrajAxis = ax
        void renderMain()
      })
      axisSeg.append(b)
    }
    tHead.append(axisSeg)
    tPanel.append(tHead)

    const chart = v3RenderTrajectorySvg(v3.heldout, v3.arms ?? [], state.v3TrajAxis)
    if (chart) {
      const tw = el("div", "v3-traj-wrap")
      tw.append(chart.svg)
      tPanel.append(tw)
      const leg = el("div", "v3-traj-legend")
      chart.armNames.forEach((arm, idx) => {
        const item = el("span", "v3-legend-item")
        const dot = el("span", "v3-legend-dot")
        dot.style.background = v3ArmColor(arm, idx)
        item.append(dot, document.createTextNode(arm))
        leg.append(item)
      })
      tPanel.append(leg)
    }
    wrap.append(tPanel)
  }

  // 4. 配对 Bootstrap 95% CI 森林图与表
  if (v3.heldout?.comparisons?.length) {
    const cPanel = el("section", "v3-panel")
    const cHead = el("div", "v3-panel-head")
    cHead.append(
      el("div", "v3-panel-title", "同种子同座次 95% Bootstrap 配对区间（revised − base）"),
      el("div", "v3-panel-sub", "总体 n=144、单对手 n=48 · 未做多重比较校正，不夸大显著性"),
    )
    cPanel.append(cHead)

    const ovWrap = el("div", "ov-wrap")
    const tab = el("table", "ov")
    const thead = el("thead")
    const htr = el("tr")
    for (const h of ["配对 (revised − base)", "总体 Δ (pp) & 95% CI", "森林图", "train 95% CI", "pub-a 95% CI", "pub-b 95% CI"]) htr.append(el("th", null, h))
    thead.append(htr)
    tab.append(thead)
    const tbody = el("tbody")
    const fmtCi = (o) => {
      if (!o || !o.ci) return "—"
      const sign = o.meanDiffPp >= 0 ? "+" : ""
      return `${sign}${o.meanDiffPp.toFixed(2)} [${(o.ci.lower * 100).toFixed(2)}, ${(o.ci.upper * 100).toFixed(2)}]`
    }
    for (const cmp of v3.heldout.comparisons) {
      const tr = el("tr")
      tr.append(el("td", null, `${cmp.revisedArm} − ${cmp.baseArm}`))
      tr.append(el("td", "num", fmtCi(cmp.overall)))
      const ftd = el("td")
      if (cmp.overall?.ci) {
        const box = el("div", "v3-ci-cell")
        box.append(v3ForestSvg(cmp.overall.meanDiffPp, cmp.overall.ci.lower, cmp.overall.ci.upper))
        ftd.append(box)
      } else ftd.textContent = "—"
      tr.append(ftd)
      tr.append(el("td", "num", fmtCi(cmp.perOpponent?.train)))
      tr.append(el("td", "num", fmtCi(cmp.perOpponent?.["pub-a"])))
      tr.append(el("td", "num", fmtCi(cmp.perOpponent?.["pub-b"])))
      tbody.append(tr)
    }
    tab.append(tbody)
    ovWrap.append(tab)
    cPanel.append(ovWrap)
    wrap.append(cPanel)
  }

  // 5. 单线臂快慢环日程 & 种群臂谱系板 + MetaInsight
  const singleArms = (v3.arms ?? []).filter((a) => a.pipeline === "single-line")
  if (singleArms.length) {
    const sPanel = el("section", "v3-panel")
    sPanel.append(el("div", "v3-panel-head", el("div", "v3-panel-title", "单线双速演化日程（点击轮次跳转对应决策树）")))
    const list = el("div", "v3-schedule-list")
    for (const arm of singleArms) {
      const blk = el("div", "v3-arm-block")
      const bHead = el("div", "v3-arm-block-head")
      bHead.append(
        el("strong", null, arm.arm),
        el("span", "badge", `快环 ${arm.evolution?.fast?.triggers ?? 0} 次 · 慢环 ${arm.evolution?.slow?.triggers ?? 0} 次 · 采纳 ${arm.evolutionChildrenAdopted ?? 0}`),
      )
      blk.append(bHead)
      const strip = el("div", "v3-rounds-strip")
      for (const r of arm.roundsTimeline ?? []) {
        const t = treesOf(ds).find((x) => x.unit === arm.arm && x.layer === "general" && x.gen === r.gen)
        const cls =
          r.decision === "adopt"
            ? "is-adopt"
            : r.guard === "reject" || r.decision === "reject"
              ? "is-reject"
              : r.mode === "slow"
                ? "is-slow"
                : "is-fast"
        const pill = el("button", `v3-round-pill ${cls}`)
        pill.type = "button"
        pill.append(
          el("span", "v3-round-top", `${r.gen} · ${r.mode === "slow" ? "慢环" : r.mode === "author" ? "起草" : "快环"}`),
          el("span", "v3-round-sub", r.guard ? `${r.decision} (${r.guard})` : r.decision ?? "—"),
        )
        if (r.reason) pill.title = r.reason
        if (t) pill.addEventListener("click", () => selectTree(t))
        strip.append(pill)
      }
      blk.append(strip)
      list.append(blk)
    }
    sPanel.append(list)
    wrap.append(sPanel)
  }

  const popArms = (v3.arms ?? []).filter((a) => a.pipeline === "population")
  for (const arm of popArms) {
    const pPanel = el("section", "v3-panel")
    const pHead = el("div", "v3-panel-head")
    pHead.append(
      el("div", "v3-panel-title", `种群谱系与元认知演化 · ${arm.arm}`),
      el(
        "div",
        "v3-panel-sub",
        `子代 ${arm.evolutionChildrenProduced ?? 0} · 共享历史错误 ${arm.population?.errors?.length ?? 0} 条`,
      ),
    )
    pPanel.append(pHead)

    const cols = el("div", "v3-pop-cols")
    const genNums = [...new Set((arm.population?.candidates ?? []).map((c) => c.generation))].sort((a, b) => a - b)
    for (const gNum of genNums) {
      const gInfo = arm.population?.generations?.find((x) => x.generation === gNum)
      const col = el("div", "v3-pop-col")
      const colHead = el("div", "v3-pop-col-head")
      colHead.append(
        el("span", null, `g${gNum} · ${gNum === 0 ? "异构起草" : gInfo?.stage === "me" ? "ME 周期" : "NE 演化"}`),
        el("span", "tag", gInfo?.poolId ?? ""),
      )
      col.append(colHead)
      const cands = (arm.population?.candidates ?? []).filter((c) => c.generation === gNum)
      for (const c of cands) {
        const t = treesOf(ds).find((x) => x.key === c.treeKey)
        const card = el("div", `v3-cand-card${c.isPublished ? " is-champ" : c.inParentPool ? " is-pool" : ""}`)
        const cTop = el("div", "v3-cand-top")
        cTop.append(el("span", "v3-cand-id", `${c.gen}${c.behaviorId ? ` · ${c.behaviorId.slice(0, 8)}` : ""}`))
        const cBadges = el("div", "btn-group")
        cBadges.append(el("span", "badge", V3_OP_LABEL[c.operator] ?? c.operator))
        if (c.isPublished) cBadges.append(el("span", "badge v3-pub", "★ 发布"))
        else if (c.inParentPool) cBadges.append(el("span", "badge", "父代池"))
        cTop.append(cBadges)
        card.append(cTop)

        if (c.parentBehaviorIds?.length) {
          card.append(el("div", "v3-round-sub", `父代: ${c.parentBehaviorIds.map((p) => p.slice(0, 7)).join(" × ")}`))
        }
        const mRow = el("div", "v3-cand-metrics")
        const confirmEv = c.evaluations?.find((e) => e.phase === "confirm") ?? c.evaluations?.[0]
        for (const ev of c.evaluations ?? []) {
          if (ev.score != null) mRow.append(el("span", null, `${ev.phase === "quick" ? "Q" : ev.phase === "confirm" ? "C" : ev.phase}:${(ev.score * 100).toFixed(0)}%`))
        }
        if (confirmEv?.metrics?.["fixed_dealt_r1.mean"] != null) {
          mRow.append(el("span", null, `输出 ${Number(confirmEv.metrics["fixed_dealt_r1.mean"]).toFixed(2)}`))
          mRow.append(el("span", null, `余骰 ${Number(confirmEv.metrics["fixed_dice_left_r1.mean"] ?? 0).toFixed(2)}`))
        }
        if (mRow.childNodes.length) card.append(mRow)
        if (t) card.addEventListener("click", () => selectTree(t))
        col.append(card)
      }
      cols.append(col)
    }
    pPanel.append(cols)

    // MetaInsight 卡片
    for (const mi of arm.population?.metaInsights ?? []) {
      const box = el("div", "v3-insight-card")
      const mh = el("div", "v3-panel-head")
      mh.append(
        el("div", "v3-panel-title", `MetaInsight (g${mi.generation})`),
        el("span", "badge warn", `收敛状态: ${mi.convergence ?? "—"}`),
      )
      box.append(mh)
      if (mi.publicSummary) box.append(el("div", "v3-prose", mi.publicSummary))
      if (mi.strongComponents?.length) {
        box.append(el("div", "kw", "强组件 strongComponents"))
        const ul = el("ul", "v3-insight-list")
        for (const s of mi.strongComponents) ul.append(el("li", null, s))
        box.append(ul)
      }
      if (mi.blindSpots?.length) {
        box.append(el("div", "kw", "盲区 blindSpots"))
        const ul = el("ul", "v3-insight-list")
        for (const s of mi.blindSpots) ul.append(el("li", null, s))
        box.append(ul)
      }
      if (mi.directions?.length) {
        box.append(el("div", "kw", "重构方向 directions"))
        const dg = el("div", "v3-dir-grid")
        for (const d of mi.directions) {
          const dc = el("div", "v3-dir-card")
          dc.append(el("div", "v3-dir-title", `${d.id ?? ""} ${d.name ?? ""}`))
          if (d.rationale) dc.append(el("div", "v3-round-sub", d.rationale))
          dg.append(dc)
        }
        box.append(dg)
      }
      pPanel.append(box)
    }

    if (arm.population?.errors?.length) {
      const det = el("details", "stats-details")
      det.append(el("summary", null, `共享历史错误事件（${arm.population.errors.length} 条）`))
      for (const er of arm.population.errors) {
        det.append(el("div", "opening-row", `g${er.generation ?? "?"} [${er.stage ?? ""}/${er.code ?? ""}] ${er.message ?? ""}`))
      }
      pPanel.append(det)
    }

    wrap.append(pPanel)
  }

  return wrap
}

// ── 侧栏 / 控件 ──

/**
 * 分组行（模型 / 卡组 / 层）：**不可点选**，样式上刻意与可点选的叶子行区分开
 * —— 旧实现给分组行也挂了 `nav-item`，于是界面上分不出「哪些栏能点」：
 * 卡组行、层行看上去和代行一样，点了却没有任何反应。
 * `level` = 1/2/3，只用于缩进与字重（见 viewer.css 的 .nav-lv*）。
 */
function navNode(level, label, countText, title) {
  const row = el("div", `nav-node nav-lv${level}`)
  row.append(el("span", "nav-label", label))
  if (countText != null) row.append(el("span", "cnt", countText))
  if (title) row.title = title
  return row
}

/** 切换数据集：与顶部「数据集」下拉同一套状态更新 */
function switchDataset(d) {
  state.sel.dataset = d.id
  state.data = d
  resetSelection()
  syncControls()
  renderSidebar()
  renderMain()
}

function renderSidebar() {
  const ds = state.data
  const nav = $("nav-tree")
  clear(nav)
  const nf = (state.navFilter ?? "").trim().toLowerCase()

  // 只展开**当前**数据集，其余收进列表底部的折叠区（顶部「数据集」下拉是主入口）。
  // 旧实现在这里遍历全部数据集，每个非当前数据集占「表头 + 点击切换」两行，
  // 在当前机器的 39 个数据集下就是 70 多行噪音，把真正可选的树行整个埋掉。
  const head = el("div", "nav-ds")
  head.append(el("span", "nav-label", ds.id))
  head.append(el("span", "cnt", `${treesOf(ds).length} 棵`))
  head.title = `当前数据集 ${ds.id}`
  nav.append(head)
  nav.append(el("div", "nav-hint", "末级「代」可点选 · 上面三级是分组"))

  for (const d of [ds]) {
    for (const m of d.models) {
      const g = el("div", "nav-group")
      const mrow = navNode(1, m.id, String(treesOf(d).filter((t) => t.model === m.id).length), `模型 ${m.id} — 分组，不可点选`)
      if (state.sel.model === m.id) mrow.classList.add("is-ancestor")
      g.append(mrow)
      let modelVisibleLeaves = 0
      for (const unit of unitsOf(d, m.id)) {
        // 侧栏：无单棵树时按单元说（多牌组单元会自行标注）。plans 布局里单元目录名
        // 常与模型同名（plans/<模型>/ 就是单元），此时去掉重复的模型前缀，
        // 否则模型行和卡组行长得一样，层级看不出来。
        const raw = unitLabelOf(d, m.id, unit)
        const label = raw.startsWith(m.id) ? (raw.slice(m.id.length).replace(/^[\s·\-_]+/, "").trim() || raw) : raw
        const urow = navNode(2, label, String(treesOf(d).filter((t) => t.model === m.id && t.unit === unit).length), `卡组 ${unit} — 分组，不可点选`)
        if (state.sel.model === m.id && state.sel.unit === unit) urow.classList.add("is-ancestor")
        const unitEls = []

        for (const L of layersOf(d, m.id, unit)) {
          // 层名必须回缀 label：plans 布局下同一个（模型, 卡组）里会有十几个只有
          // label 不同的产物（anchor.d0 / anchor.d1 / ctrl.d0 …），只写「General」
          // 就是一串同文行，根本看不出哪一行对应哪棵树。
          const short = L.layer === "general" ? "General" : "Single"
          const layerText = L.label ? `${short} · ${L.label}` : short
          const lrow = navNode(3, layerText, null, `层 — 分组，不可点选\n${layerLabel(L.layer, L.label, L.tree)}`)
          if (state.sel.model === m.id && state.sel.unit === unit && state.sel.layer === L.layer && (state.sel.label ?? null) === (L.label ?? null)) {
            lrow.classList.add("is-ancestor")
          }
          if (L.layer === "single") {
            const t = treesOf(d).find((x) => x.model === m.id && x.unit === unit && x.layer === "single" && x.label === L.label)
            const opp = t?.opponentCharacters
            if (opp) lrow.append(el("span", "cnt", opp.map((c) => state.fmt.idName(c)).join("/")))
          }
          const layerLeaves = []

          for (const gen of gensOfModel(d, m.id).filter((gen) => treesOf(d).some((t) => t.model === m.id && t.unit === unit && t.layer === L.layer && (t.label ?? null) === (L.label ?? null) && t.gen === gen))) {
            const t = treesOf(d).find(
              (x) => x.model === m.id && x.unit === unit && x.layer === L.layer && (x.label ?? null) === (L.label ?? null) && x.gen === gen,
            )
            if (nf) {
              const hay = `${t?.unit ?? ""} ${t?.layer ?? ""} ${t?.label ?? ""} ${t?.gen ?? ""} ${t?.v3?.stageKind ?? ""} ${t?.v3?.behaviorId ?? ""} ${t?.summary?.planId ?? ""}`.toLowerCase()
              if (!hay.includes(nf)) continue
            }
            const on = ds === d && state.sel.model === m.id && state.sel.unit === unit && state.sel.layer === L.layer && (state.sel.label ?? null) === (L.label ?? null) && state.sel.gen === gen
            const b = el("button", `nav-item nav-leaf nav-lv4${on ? " is-on" : ""}`)
            b.append(el("span", "nav-label", gen))
            // 形态徽章：同一 (单元, 代) 下 V1 / V2 并列时，导航里必须能一眼分开
            if (t?.form) b.append(el("span", `nav-form nav-form-${t.form.toLowerCase()}`, t.form))
            else if (L.tree?.form) b.append(el("span", `nav-form nav-form-${L.tree.form.toLowerCase()}`, L.tree.form))
            if (t?.v3) {
              if (t.v3.isPublished) b.append(el("span", "nav-v3-tag is-pub", "★"))
              else if (t.v3.gate?.decision === "adopt") b.append(el("span", "nav-v3-tag is-adopt", "✓"))
              else if (t.v3.stageKind === "slow-rewrite") b.append(el("span", "nav-v3-tag is-slow", "RW"))
              else if (t.v3.stageKind === "crossover") b.append(el("span", "nav-v3-tag is-cross", "CR"))
              else if (t.v3.stageKind === "mutate") b.append(el("span", "nav-v3-tag is-mut", "MU"))
            }
            const cs = t?.changeSummary
            if (cs && cs.changed > 0) {
              const chip = el("span", "nav-change")
              if (cs.added) chip.append(el("span", "delta-up", `+${cs.added}`))
              if (cs.modified) chip.append(el("span", "chg-mod", `~${cs.modified}`))
              if (cs.removed) chip.append(el("span", "delta-down", `−${cs.removed}`))
              chip.title = `对比 ${cs.base}：新增 ${cs.added} · 修改 ${cs.modified} · 删除 ${cs.removed}`
              b.append(chip)
            }
            const r = d.ratings?.byModel?.[`${m.id}@${gen}`]
            b.append(el("span", "cnt", r ? `μ${r.mu.toFixed(0)}` : String(t?.summary.counts.rules ?? "")))
            const cb = cloneBadgeNode(t?.stats)
            if (cb) {
              cb.classList.add("nav-badge")
              b.append(cb)
            }
            b.title = `${t?.relPath}\n规则 ${t?.summary.counts.rules} · 条件 ${t?.summary.counts.conditions}${cs ? `\n对比 ${cs.base}：+${cs.added} ~${cs.modified} −${cs.removed}${cs.openingChanged ? ` · 开局 ${cs.openingChanged}` : ""}` : "\n首代，无对比"}${t?.stats ? `\n克隆覆盖 ${(cloneCoverageRate(t.stats) * 100).toFixed(1)}% · 跨 scope 多余 ${t.stats.crossScopeExtra} · reason ${t.stats.reasonChars} 字符` : "\n（无统计）"}`
            b.addEventListener("click", () => selectTree(t))
            layerLeaves.push(b)
          }
          if (layerLeaves.length) {
            unitEls.push(lrow, ...layerLeaves)
          }
        }
        if (unitEls.length) {
          g.append(urow, ...unitEls)
          modelVisibleLeaves += unitEls.length
        }
      }
      if (modelVisibleLeaves || !nf) nav.append(g)
    }
  }

  // 其他数据集：默认折叠。展开后一行一个（旧实现是「表头 + 点击切换」两行），
  // 且用与树叶行同一套可点选样式 —— 可点的一律长这样。
  const others = state.manifest.datasets.filter((d) => d.id !== ds.id)
  if (others.length) {
    const box = el("details", "nav-others")
    box.append(el("summary", null, `其他数据集 · ${others.length}`))
    for (const d of others) {
      const b = el("button", "nav-item nav-leaf nav-ds-switch")
      b.append(el("span", "nav-label", d.id))
      b.append(el("span", "cnt", `${d.trees?.length ?? 0} 棵`))
      b.title = `切换到数据集 ${d.id}`
      b.addEventListener("click", () => switchDataset(d))
      box.append(b)
    }
    nav.append(box)
  }
}

function renderLegend() {
  const box = $("legend")
  clear(box)
  box.append(el("h4", null, "条件类别"))
  for (const [k, label] of Object.entries(CATEGORY_CN)) {
    const row = el("div", "legend-row")
    const sw = el("span", "swatch")
    sw.style.background = `var(--cat-${k})`
    row.append(sw, el("span", null, label))
    box.append(row)
  }
  box.append(el("h4", null, "规则变化"))
  for (const [cls, label] of [["var(--ok)", "＋ 新增规则"], ["var(--bad)", "− 已删除规则"], ["var(--warn)", "≠ 优先级变化"], ["var(--accent)", "✎ 仅理由变化"], ["var(--fg-faint)", "遮蔽（静态不可达）"]]) {
    const row = el("div", "legend-row")
    const sw = el("span", "swatch")
    sw.style.background = cls
    row.append(sw, el("span", null, label))
    box.append(row)
  }
}

/* ══════════════════ 流程图视图（Plan A：图标主导 + 弹出详情 + 分组折叠）══════════════════ */

const ACTION_RING_CLS = {
  useSkill: "skill",
  playCard: "card",
  switchActive: "switch",
  elementalTuning: "tune",
  declareEnd: "end",
}

const TAIL_GROUP_ORDER = ["useSkill", "playCard", "switchActive", "elementalTuning", "declareEnd"]

function flowOpStr(op) {
  return OP_CN[op] ?? String(op ?? "")
}

function flowShortVal(value) {
  if (typeof value === "boolean") return value ? "✓" : "✗"
  if (typeof value === "string" && value.startsWith("$")) {
    const tail = value.slice(1).split(".").slice(-1)[0]
    if (tail === "maxEnergy") return "满充能"
    if (tail === "maxHealth") return "满血"
    return `$${tail}`
  }
  if (value == null) return "—"
  const s = String(value)
  return s.length > 10 ? `${s.slice(0, 9)}…` : s
}

/**
 * 把单条 when 条件浓缩为「图标主导」徽章描述符（纯函数，可在 Node 单测）。
 * 画布上只渲染图标 + 运算符/阈值微章；完整中文描述与原始表达式留在 hover / 详情抽屉。
 */
export function compactCondBadge(fmt, cond) {
  if (isAnyOfCond(cond)) {
    const members = cond.anyOf.map((m) => compactCondBadge(fmt, m))
    const fc = fmt.condition(cond)
    return {
      kind: "anyof",
      svg: null,
      cardId: null,
      sideTag: "",
      miniTag: "任一",
      shortLabel: "",
      op: "",
      valText: "",
      cat: fc.cat,
      title: fc.raw,
      raw: fc.raw,
      members,
    }
  }
  const field = String(cond?.field ?? "")
  const opRaw = String(cond?.op ?? "")
  const op = flowOpStr(opRaw)
  const val = cond?.value
  const fc = fmt.condition(cond)
  const info = fmt.fieldInfo(field)
  const title = [`${fc.label} ${fc.op} ${fc.val.text}`, `(${fc.raw})`, fc.source].filter(Boolean).join("\n")
  const isEnemy = field.startsWith("opponent.") || field.startsWith("opp.")
  const sideTag = isEnemy ? "对手" : ""

  // ① 骰子字段：直接用元素骰 SVG + op + 数字
  const elem = diceElementOf(field)
  if (elem) {
    return {
      kind: "dice",
      svg: ELEMENT_DICE_SVG[elem] ?? "DiceVoid",
      cardId: null,
      sideTag: "",
      miniTag: field.includes("withinTunings") ? "含调和" : "",
      shortLabel: "",
      op,
      valText: flowShortVal(val),
      cat: "dice",
      title,
      raw: fc.raw,
      members: null,
    }
  }
  if (/^dice\.(?:total|omni|same|void|legend)$/.test(field) || /^opponent\.dice\.total$/.test(field)) {
    const sub = field.split(".").pop()
    const svg = sub === "omni" ? "DiceOmniS" : sub === "same" ? "DiceSame" : sub === "legend" ? "DiceLegend" : "DiceVoid"
    const diceSubTag = { total: "总骰", omni: "万能", same: "同色", void: "无色", legend: "秘传" }[sub] ?? ""
    return {
      kind: "dice",
      svg,
      cardId: null,
      sideTag: isEnemy ? "对手" : "",
      miniTag: diceSubTag,
      shortLabel: "",
      op,
      valText: flowShortVal(val),
      cat: isEnemy ? "opponent" : "dice",
      title,
      raw: fc.raw,
      members: null,
    }
  }
  if (field === "self.diceSpentThisTurn") {
    return { kind: "svg", svg: "DiceVoid", cardId: null, sideTag: "", miniTag: "已花骰", shortLabel: "", op, valText: flowShortVal(val), cat: "dice", title, raw: fc.raw, members: null }
  }
  if (field === "self.tuningsThisGame") {
    return { kind: "svg", svg: "TuningIcon", cardId: null, sideTag: "", miniTag: "本局调和", shortLabel: "", op, valText: flowShortVal(val), cat: "history", title, raw: fc.raw, members: null }
  }

  // ② 角色 defId / 出战 / 存活 / HP / 充能 / 状态 / V4 控制与顺位
  if (field === "endPhase.ifBothEndNow.opponent.active.projectedHp") {
    return { kind: "svg", svg: "HourglassIcon", cardId: null, sideTag: "对手", miniTag: "结束HP", shortLabel: "", op, valText: flowShortVal(val), cat: "threat", title, raw: fc.raw, members: null }
  }
  if (field === "endPhase.ifBothEndNow.opponent.active.projectedHpIsExact") {
    return { kind: "svg", svg: "HourglassIcon", cardId: null, sideTag: "", miniTag: "精确预测", shortLabel: "", op: opRaw === "==" && typeof val === "boolean" ? "" : op, valText: flowShortVal(val), cat: "process", title, raw: fc.raw, members: null }
  }
  const nextMatch = /^(self|opponent)\.nextActive\.(defId|hp|aura|alive)$/.exec(field)
  if (nextMatch) {
    const [, who, prop] = nextMatch
    const enemy = who === "opponent"
    const valStr = typeof val === "string" ? val.toLowerCase() : ""
    const svg = prop === "hp" ? "HealthIcon" : prop === "aura" ? (ELEMENT_DICE_SVG[valStr] ?? "SkillButtonReactIcon") : "SwitchActiveIcon"
    const sub = { defId: "顺位下位", hp: "顺位HP", aura: "顺位附着", alive: "顺位存活" }[prop]
    return { kind: "svg", svg, cardId: null, sideTag: enemy ? "对手" : "", miniTag: sub, shortLabel: "", op: opRaw === "==" && (typeof val === "boolean" || ELEMENT_DICE_SVG[valStr]) ? "" : op, valText: ELEMENT_DICE_SVG[valStr] ? "" : flowShortVal(val), cat: enemy ? "opponent" : "self", title, raw: fc.raw, members: null }
  }
  const withAuraMatch = /^(self|opponent)\.characters\.withAura\.(cryo|hydro|pyro|electro|anemo|geo|dendro)\.count$/.exec(field)
  if (withAuraMatch) {
    const [, who, elem] = withAuraMatch
    const enemy = who === "opponent"
    return { kind: "svg", svg: ELEMENT_DICE_SVG[elem] ?? "SkillButtonReactIcon", cardId: null, sideTag: enemy ? "对手" : "", miniTag: "附着数", shortLabel: "", op, valText: flowShortVal(val), cat: "board", title, raw: fc.raw, members: null }
  }

  const charMatch = /^(self|opponent)\.(?:active|characters\.(\d+))\.(hp|maxHealth|energy|maxEnergy|alive|satied|aura|element|defId|shield|nightsoul|frozen|canAct)$/.exec(field)
  if (charMatch) {
    const [, who, charIdRaw, prop] = charMatch
    const enemy = who === "opponent"
    const charId = charIdRaw ? Number(charIdRaw) : prop === "defId" && typeof val === "number" ? val : null
    if (prop === "defId") {
      return {
        kind: charId != null ? "card" : "svg",
        svg: charId != null ? null : "SwitchActiveIcon",
        cardId: charId,
        sideTag: enemy ? "对手" : "我方",
        miniTag: "出战",
        shortLabel: charId != null ? "" : flowShortVal(val),
        op: opRaw === "==" ? "" : op,
        valText: charId != null ? "" : flowShortVal(val),
        cat: enemy ? "opponent" : "self",
        title,
        raw: fc.raw,
        members: null,
      }
    }
    if (prop === "hp" || prop === "maxHealth") {
      return { kind: "svg", svg: "HealthIcon", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: prop === "maxHealth" ? "血量上限" : "血量", shortLabel: "", op, valText: flowShortVal(val), cat: enemy ? "opponent" : "self", title, raw: fc.raw, members: null }
    }
    if (prop === "energy" || prop === "maxEnergy") {
      return { kind: "svg", svg: val === 0 && opRaw === "==" ? "EnergyIconEmpty" : "EnergyIconActive", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: prop === "maxEnergy" ? "充能上限" : "充能", shortLabel: "", op, valText: flowShortVal(val), cat: enemy ? "opponent" : "self", title, raw: fc.raw, members: null }
    }
    if (prop === "alive") {
      const deadCheck = (opRaw === "==" && val === false) || (opRaw === "!=" && val === true)
      return { kind: "svg", svg: deadCheck ? "DefeatedIcon" : "HealthIcon", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: deadCheck ? "已阵亡" : "存活", shortLabel: "", op: "", valText: "", cat: enemy ? "opponent" : "self", title, raw: fc.raw, members: null }
    }
    if (prop === "shield") {
      return { kind: "svg", svg: "BarrierIcon", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: "护盾", shortLabel: "", op, valText: flowShortVal(val), cat: enemy ? "opponent" : "board", title, raw: fc.raw, members: null }
    }
    if (prop === "aura" || prop === "element") {
      const valStr = typeof val === "string" ? val.toLowerCase() : ""
      const elemSvg = ELEMENT_DICE_SVG[valStr] ?? "SkillButtonReactIcon"
      return { kind: "svg", svg: elemSvg, cardId: charId, sideTag: enemy ? "对手" : "", miniTag: prop === "aura" ? "附着" : "元素", shortLabel: "", op: opRaw === "==" ? "" : op, valText: ELEMENT_DICE_SVG[valStr] ? "" : flowShortVal(val), cat: "board", title, raw: fc.raw, members: null }
    }
    if (prop === "frozen" || prop === "canAct") {
      return { kind: "svg", svg: prop === "frozen" ? "DiceCryo" : "TriggerIcon", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: prop === "frozen" ? "冻结" : "可行动", shortLabel: "", op: opRaw === "==" && typeof val === "boolean" ? "" : op, valText: flowShortVal(val), cat: enemy ? "opponent" : "self", title, raw: fc.raw, members: null }
    }
    return { kind: "svg", svg: prop === "satied" ? "ArtifactIcon" : "SkillButtonReactIcon", cardId: charId, sideTag: enemy ? "对手" : "", miniTag: prop === "satied" ? "饱腹" : "夜魂", shortLabel: "", op, valText: flowShortVal(val), cat: "observability", title, raw: fc.raw, members: null }
  }

  // ③ 卡牌 / 技能 / 召唤物 / 支援 / 状态（携带 defId 实体图标）
  const idVal = info.id != null ? Number(info.id) : null
  if (idVal != null && Number.isFinite(idVal)) {
    let miniTag = ""
    let fallbackSvg = "ExchangeCard"
    if (field.startsWith("hand.hasCard")) { miniTag = "手牌"; fallbackSvg = "ExchangeCard" }
    else if (field.startsWith("endPhase.ifBothEndNow.self.supports.")) { miniTag = "结束触发"; fallbackSvg = "ArtifactIcon" }
    else if (field.includes("canAfford")) { miniTag = "可支付"; fallbackSvg = "DiceOmniS" }
    else if (field.includes("cardPlayedThisTurn")) { miniTag = "本回合用"; fallbackSvg = "ClockIcon" }
    else if (field.includes("cardPlayedThisGame")) { miniTag = "本局用"; fallbackSvg = "HistoryIcon" }
    else if (field.includes("summons")) { miniTag = "召唤"; fallbackSvg = "CardFrameSummon" }
    else if (field.includes("supports")) { miniTag = "支援"; fallbackSvg = "ArtifactIcon" }
    else if (field.includes("combatStatus") || field.includes("hasStatus")) { miniTag = "状态"; fallbackSvg = "SkillButtonReactIcon" }
    else if (field.includes("holdP") || field.includes("hasCardP")) { miniTag = "持有率"; fallbackSvg = "CardCountHintBlue" }
    const conciseBool =
      typeof val === "boolean" && opRaw === "=="
        ? { op: "", valText: val ? "✓" : "✗" }
        : typeof val === "number" && opRaw === ">=" && val === 1
          ? { op: "", valText: "✓" }
          : { op, valText: flowShortVal(val) }
    return {
      kind: "card",
      svg: fallbackSvg,
      cardId: idVal,
      sideTag,
      miniTag,
      shortLabel: "",
      op: conciseBool.op,
      valText: conciseBool.valText,
      cat: fc.cat,
      title,
      raw: fc.raw,
      members: null,
    }
  }

  // ④ 常见语义计数器与流程字段
  if (/^(hand|opponent\.hand)\.count$/.test(field)) {
    return { kind: "svg", svg: "CardCountHintBlue", cardId: null, sideTag: isEnemy ? "对手" : "", miniTag: "手牌", shortLabel: "", op, valText: flowShortVal(val), cat: fc.cat, title, raw: fc.raw, members: null }
  }
  if (/^hand\.countWithTag\.(\w+)$/.test(field)) {
    const tag = field.split(".").pop()
    const tagSvg = tag === "weapon" ? "WeaponIcon" : tag === "artifact" ? "ArtifactIcon" : tag === "talent" ? "TalentIcon" : "CardCountHintBlue"
    return { kind: "svg", svg: tagSvg, cardId: null, sideTag: "", miniTag: TAG_CN[tag] ?? tag, shortLabel: "", op, valText: flowShortVal(val), cat: "hand", title, raw: fc.raw, members: null }
  }
  if (field === "round" || field === "actionsTakenThisTurn") {
    return { kind: "svg", svg: field === "round" ? "RoundTurnBlue" : "ClockIcon", cardId: null, sideTag: "", miniTag: field === "round" ? "回合" : "行动数", shortLabel: "", op, valText: flowShortVal(val), cat: "process", title, raw: fc.raw, members: null }
  }
  if (field.startsWith("self.summons.") || field.startsWith("opponent.summons.")) {
    return { kind: "svg", svg: "CardFrameSummon", cardId: null, sideTag, miniTag: "召唤物", shortLabel: "", op, valText: flowShortVal(val), cat: "board", title, raw: fc.raw, members: null }
  }
  if (field.startsWith("self.supports.") || field.startsWith("opponent.supports.")) {
    return { kind: "svg", svg: "ArtifactIcon", cardId: null, sideTag, miniTag: "支援区", shortLabel: "", op, valText: flowShortVal(val), cat: "board", title, raw: fc.raw, members: null }
  }
  if (field.startsWith("opp.threat.")) {
    const isBurst = field.includes("burst")
    const sub = field.includes("lethal") ? "可斩杀" : isBurst ? "满爆发" : "威胁伤"
    return { kind: "svg", svg: isBurst ? "EnergyIconActive" : "DamageIcon", cardId: null, sideTag: "对手", miniTag: sub, shortLabel: "", op: opRaw === "==" && typeof val === "boolean" ? "" : op, valText: flowShortVal(val), cat: "threat", title, raw: fc.raw, members: null }
  }
  if (field.startsWith("opp.estimate.")) {
    return { kind: "svg", svg: "CardCountHintBlue", cardId: null, sideTag: "对手", miniTag: "手牌估", shortLabel: "", op, valText: flowShortVal(val), cat: "threat", title, raw: fc.raw, members: null }
  }
  if (field.startsWith("plan.flag.") || field.startsWith("plan.turnFlag.")) {
    const fname = field.split(".").pop() ?? ""
    return { kind: "svg", svg: "TriggerIcon", cardId: null, sideTag: "", miniTag: fname.length > 10 ? `${fname.slice(0, 9)}…` : fname, shortLabel: "", op: opRaw === "==" && typeof val === "boolean" ? "" : op, valText: flowShortVal(val), cat: "flag", title, raw: fc.raw, members: null }
  }
  if (field.includes("aliveCount")) {
    return { kind: "svg", svg: "HealthIcon", cardId: null, sideTag, miniTag: "存活数", shortLabel: "", op, valText: flowShortVal(val), cat: fc.cat, title, raw: fc.raw, members: null }
  }
  if (field.includes("declaredEnd")) {
    return { kind: "svg", svg: "Exit", cardId: null, sideTag, miniTag: "已结束", shortLabel: "", op: "", valText: flowShortVal(val), cat: fc.cat, title, raw: fc.raw, members: null }
  }

  // ⑤ 兜底短文本（截断不出现 unknown/undefined）
  const rawLab = String(fc.label || field || "条件").replace(/（.*?）/g, "").trim()
  const shortLabel = rawLab.length > 10 ? `${rawLab.slice(0, 10)}…` : rawLab
  return {
    kind: "text",
    svg: null,
    cardId: null,
    sideTag,
    miniTag: "",
    shortLabel,
    op,
    valText: flowShortVal(val),
    cat: fc.cat,
    title,
    raw: fc.raw,
    members: null,
  }
}

/** 合并 plan.selectCard 与 plan.opening.selectCard（去重） */
function collectSelectCard(plan) {
  const top = Array.isArray(plan?.selectCard) ? plan.selectCard : []
  const nested = Array.isArray(plan?.opening?.selectCard) ? plan.opening.selectCard : []
  return top.length ? top : nested
}

let flowInstanceSeq = 0

/**
 * 构建决策流程图的数据模型（纯函数，可在 Node 单测）。
 * 按真实执行结构组织：Opening → (mesh-dag / intent-ladder) → Phases → Global Primary + Tail Groups。
 */
export function buildFlowModel(fmt, plan, tree = null, { diff = null, hits = null, thenMiss = null, shadowedGlobal = null } = {}) {
  const o = plan?.opening ?? {}
  const opening = {
    chooseActive: Array.isArray(o.chooseActive) ? o.chooseActive : [],
    mulliganKeep: (Array.isArray(o.mulligan) ? o.mulligan : []).filter((x) => x?.keep),
    mulliganToss: (Array.isArray(o.mulligan) ? o.mulligan : []).filter((x) => x?.toss),
    reroll: Array.isArray(o.reroll) ? o.reroll : [],
    selectCard: collectSelectCard(plan),
    defeatChooseActive: Array.isArray(plan?.onDefeatChooseActive) ? plan.onDefeatChooseActive : [],
  }
  opening.totalCount =
    opening.chooseActive.length +
    opening.mulliganKeep.length +
    opening.mulliganToss.length +
    opening.reroll.length +
    opening.selectCard.length +
    opening.defeatChooseActive.length

  const globalGroup = diff?.groups?.find((g) => g.key === "global") ?? null
  const shadowMap = shadowedGlobal ?? findShadowed(plan?.rules ?? [])
  const layer = tree?.layer ?? null
  const label = tree?.label ?? null

  const buildRuleItem = (rule, origIdx, { scope, phaseId = null, intentId = null, match = null, baseRules = null, shadowed = null, baseIntent = null, forceStatus = null }) => {
    const a = fmt.action(rule?.then)
    const d = match?.byIndex?.get(origIdx)
    const status = forceStatus ?? (match ? (d?.status ?? "added") : null)
    const baseRule = status && status !== "added" && status !== "same" && status !== "removed" && baseRules ? baseRules[d.baseIndex] : null
    const delta = baseRule ? ruleDelta(baseRule, rule) : null
    const hitRes = hits && status !== "removed" ? resolveRuleHit(hits, { scope, phaseId, intentId, priority: rule?.priority, layer, label }) : null
    const hitCount = hitRes ? hitRes.count : null
    const missCount = hitRes && thenMiss && thenMiss[hitRes.key] != null ? thenMiss[hitRes.key] : null
    const whenBadges = (Array.isArray(rule?.when) ? rule.when : []).map((c) => compactCondBadge(fmt, c))
    return {
      uid: `${scope}:${phaseId ?? ""}:${intentId ?? ""}:${status ?? "cur"}:${origIdx}:${rule?.priority ?? origIdx}`,
      origIdx,
      scope,
      phaseId,
      intentId,
      rule,
      action: a,
      actionRing: ACTION_RING_CLS[a.kind] ?? "end",
      priority: rule?.priority ?? 0,
      whenBadges,
      hitKey: hitRes?.key ?? null,
      hitCount,
      missCount,
      status: status === "same" ? null : status,
      delta,
      baseRule,
      baseIntent,
      shadowedBy: shadowed?.has(origIdx) ? shadowed.get(origIdx) : null,
      searchText: fmt.ruleText(rule),
      baseSearchText: baseRule ? fmt.ruleText(baseRule) : "",
    }
  }

  // Intents（mesh-dag vs intent-ladder）
  const mesh = meshOf(plan)
  const mode = !mesh ? "linear" : mesh.edges.length > 0 ? "mesh-dag" : "intent-ladder"
  const meshLayout = mesh ? layoutMesh(mesh) : null
  const meshChangedById = new Map((diff?.mesh?.changed ?? []).map((x) => [x.cur.id, x]))
  const meshAddedIds = new Set((diff?.mesh?.added ?? []).map((x) => x.id))

  const intentNodesRaw = mesh
    ? mesh.entryOrder.map((n) => {
        const ch = meshChangedById.get(n.id) ?? null
        const intentStatus = meshAddedIds.has(n.id) ? "added" : ch ? "modified" : null
        const intentShadow = findShadowed(n.rules)
        const ruleItems = n.rules
          .map((r, i) => ({ r, i }))
          .sort((a, b) => (a.r.priority ?? 0) - (b.r.priority ?? 0) || a.i - b.i)
          .map(({ r, i }) =>
            buildRuleItem(r, i, {
              scope: "global",
              intentId: n.id,
              match: ch?.match ?? null,
              baseRules: ch?.baseRules ?? null,
              shadowed: intentShadow,
              baseIntent: ch?.base ?? null,
            }),
          )
        const scriptSteps = (n.script?.steps ?? []).map((st) => {
          const hitRes = hits ? resolveRuleHit(hits, { scope: "script", intentId: n.id, priority: st.idx, layer, label }) : null
          return {
            ...st,
            action: fmt.action(st.then),
            hitCount: hitRes?.count ?? null,
            hitKey: hitRes?.key ?? null,
            whenBadges: (st.checkpoint ?? []).map((c) => compactCondBadge(fmt, c)),
          }
        })
        const totalHits = hits
          ? ruleItems.reduce((s, it) => s + (it.hitCount ?? 0), 0) + scriptSteps.reduce((s, st) => s + (st.hitCount ?? 0), 0)
          : null
        return {
          ...n,
          uid: `intent:${n.id}`,
          kindIcon: INTENT_KIND_ICON[n.kind] ?? "TechniqueNormal",
          kindLabel: INTENT_KIND_CN[n.kind] ?? n.kind ?? "意图",
          phaseClass: n.phaseClass ?? null,
          allowEarlyEndForInitiative: Boolean(n.allowEarlyEndForInitiative),
          hasHandPolicy: Boolean(n.handPolicy),
          entryWhenBadges: (n.entryWhen ?? []).map((c) => compactCondBadge(fmt, c)),
          rules: ruleItems,
          scriptSteps,
          totalHits,
          status: intentStatus,
          diffInfo: ch,
          shadowed: mesh.shadowedIds.has(n.id),
          unreachable: mesh.unreachableIntents.some((u) => u.id === n.id),
          level: meshLayout?.level?.get(n.id) ?? 0,
        }
      })
    : []

  // Phases
  const phases = (plan?.phases ?? []).map((ph) => {
    const pg = diff?.groups?.find((g) => g.key === `phase:${ph.phaseId}`) ?? null
    const sh = findShadowed(ph.rules ?? [])
    const items = (ph.rules ?? [])
      .map((r, i) => ({ r, i }))
      .sort((a, b) => (a.r.priority ?? 0) - (b.r.priority ?? 0) || a.i - b.i)
      .map(({ r, i }) =>
        buildRuleItem(r, i, {
          scope: "phase",
          phaseId: ph.phaseId,
          match: pg?.match ?? null,
          baseRules: pg?.baseRules ?? null,
          shadowed: sh,
        }),
      )
    return {
      uid: `phase:${ph.phaseId}`,
      phaseId: ph.phaseId,
      when: ph.when ?? [],
      whenBadges: (ph.when ?? []).map((c) => compactCondBadge(fmt, c)),
      rules: items,
      totalHits: hits ? items.reduce((s, x) => s + (x.hitCount ?? 0), 0) : null,
      gateChanged: Boolean(pg?.gateChanged),
    }
  })

  // Global Rules：按真实求值序（priority 升序）排好，分成主干链（<= 10 条 + 全部命中/改写条）和可折叠尾部动作组
  const globalSorted = (plan?.rules ?? [])
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r.priority ?? 0) - (b.r.priority ?? 0) || a.i - b.i)
    .map(({ r, i }) =>
      buildRuleItem(r, i, {
        scope: "global",
        match: globalGroup?.match ?? null,
        baseRules: globalGroup?.baseRules ?? null,
        shadowed: shadowMap,
      }),
    )

  const primaryRules = []
  const tailPool = []
  const PRIMARY_LIMIT = 10
  for (let idx = 0; idx < globalSorted.length; idx++) {
    const item = globalSorted[idx]
    const hot = (item.hitCount ?? 0) > 0 || Boolean(item.status)
    if (primaryRules.length < PRIMARY_LIMIT || (hot && primaryRules.length < 16)) {
      primaryRules.push(item)
    } else {
      tailPool.push(item)
    }
  }
  const tailMap = new Map()
  for (const item of tailPool) {
    const k = item.action.kind
    if (!tailMap.has(k)) tailMap.set(k, [])
    tailMap.get(k).push(item)
  }
  const tailGroups = [...tailMap.entries()]
    .sort((a, b) => {
      const ia = TAIL_GROUP_ORDER.indexOf(a[0])
      const ib = TAIL_GROUP_ORDER.indexOf(b[0])
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a[0].localeCompare(b[0])
    })
    .map(([kind, items]) => ({
      kind,
      label: ACTION_CN[kind] ?? kind,
      icon: ACTION_ICON[kind] ?? "ExchangeCard",
      items,
      totalHits: hits ? items.reduce((s, x) => s + (x.hitCount ?? 0), 0) : null,
    }))

  const removedGlobal = (globalGroup?.match?.removed ?? []).map((i) =>
    buildRuleItem(globalGroup.baseRules[i], i, { scope: "global", forceStatus: "removed" }),
  )
  const removedIntents = diff?.mesh?.removed ?? []
  const diffCounts = diff
    ? {
        added: diff.totals?.added ?? 0,
        modified: (diff.totals?.modified ?? 0) + (diff.totals?.priority ?? 0) + (diff.totals?.reason ?? 0),
        removed: diff.totals?.removed ?? 0,
        openingChanged: diff.totals?.openingChanged ?? 0,
        intentsAdded: diff.mesh?.totals?.added ?? 0,
        intentsRemoved: diff.mesh?.totals?.removed ?? 0,
        intentsChanged: diff.mesh?.totals?.changed ?? 0,
      }
    : null

  return {
    mode,
    mesh,
    meshLayout,
    opening,
    intents: intentNodesRaw,
    phases,
    global: {
      total: globalSorted.length,
      primaryRules,
      tailGroups,
      allRules: globalSorted,
    },
    removedGlobal,
    removedIntents,
    diffCounts,
    fallback: (() => {
      const rawFb = plan?.fallback ?? tree?.summary?.fallback ?? "baseline"
      return typeof rawFb === "string" ? rawFb : (rawFb?.strategy ?? rawFb?.kind ?? rawFb?.mode ?? "baseline")
    })(),
    v4: {
      defeatChooseActiveCount: opening.defeatChooseActive.length,
      localSearchEnabled: Boolean(plan?.localSearch?.enabled),
      localSearchSummary: plan?.localSearch ? `D${plan.localSearch.maxDepth ?? "?"}·B${plan.localSearch.beamWidth ?? "?"}` : null,
      hasPhaseClass: intentNodesRaw.some((n) => Boolean(n.phaseClass)),
      handPolicyCount: flattenHandPolicy(plan?.handPolicy).length,
    },
  }
}

/** 将 compactCondBadge 描述渲染成高密度小徽章 DOM */
function renderCompactBadge(b, { maxAnyOf = 2, fmt = null } = {}) {
  if (b.kind === "anyof") {
    const g = el("span", `flow-cond-pill is-anyof cat-${b.cat}`)
    g.title = b.title
    g.append(el("span", "flow-cond-tag", "任一"))
    const shown = b.members.slice(0, maxAnyOf)
    for (let i = 0; i < shown.length; i++) {
      if (i) g.append(el("span", "flow-cond-or", "或"))
      g.append(renderCompactBadge(shown[i], { fmt }))
    }
    if (b.members.length > shown.length) g.append(el("span", "flow-cond-more", `+${b.members.length - shown.length}`))
    return g
  }
  const p = el("span", `flow-cond-pill cat-${b.cat}`)
  p.title = b.title
  if (b.sideTag) p.append(el("span", `flow-cond-side${b.sideTag === "对手" ? " is-enemy" : ""}`, b.sideTag))
  if (b.cardId != null) {
    const cardTitle = fmt ? fmt.idName(b.cardId) : String(b.cardId)
    const ci = cardIcon(b.cardId, { size: "sm", title: cardTitle })
    if (ci) {
      p.append(ci)
      // 角色属性（HP / 充能 / 护盾 / 附着 / 存活）必须紧接着保留属性矢量图标，避免只留头像丢语义
      if (b.kind === "svg" && b.svg) {
        const si = svgIcon(b.svg, { size: "sm" })
        if (si) p.append(si)
      }
    } else if (b.svg) {
      p.append(svgIcon(b.svg, { size: "sm" }) ?? document.createTextNode(""))
    }
  } else if (b.svg) {
    const si = svgIcon(b.svg, { size: "sm" })
    if (si) p.append(si)
  }
  if (b.miniTag) p.append(el("span", "flow-cond-tag", b.miniTag))
  if (b.shortLabel) p.append(el("span", "flow-cond-txt", b.shortLabel))
  const opVal = `${b.op}${b.valText}`
  if (opVal) p.append(el("span", "flow-cond-val", opVal))
  return p
}

/** 渲染流程图视图（Plan A：图标主导 + 悬停 Popover + 点击详情抽屉 + 尾部按动作折叠 + 支持对比） */
function renderFlowView(ds, tree, plan, { diffBase = null, diffBasePlan = null, crossCompare = false, paneLabel = null, onExitCompare = null } = {}) {
  const fmt = withFlagSources(state.fmt, flagChains(plan))
  const ev = state.showHits ? evidenceOf(tree) : null
  const hits = ev?.perRuleHits ?? null
  const thenMiss = ev?.perRuleThenMiss ?? null
  const diff = diffBasePlan ? diffPlans(diffBasePlan, plan) : null
  const model = buildFlowModel(fmt, plan, tree, { diff, hits, thenMiss })
  const markerId = `flow-arrow-${++flowInstanceSeq}`

  const root = el("div", "flow-view")

  // ── 顶部紧凑工具栏 ──
  const bar = el("div", "flow-toolbar")
  const left = el("div", "flow-tb-left")
  if (paneLabel) left.append(el("span", `badge flow-pane-badge${crossCompare ? " ok" : ""}`, paneLabel))
  if (Array.isArray(tree.ownCharacters) && tree.ownCharacters.length) {
    const roster = el("div", "flow-roster")
    for (const cid of tree.ownCharacters) {
      const pic = cardIcon(cid, { size: "md", title: fmt.idName(cid) })
      if (pic) roster.append(pic)
      else roster.append(badge(fmt.idName(cid)))
    }
    left.append(roster)
  }
  const titleWrap = el("div", "flow-tb-title")
  titleWrap.append(
    el("span", "flow-tb-name", `${tree.unit} · ${tree.gen}`),
    el("span", `badge form-badge ${tree.form === "V2" ? "ok" : ""}`.trim(), `形态 ${tree.form ?? "V1"}`),
    el("span", "badge", `${model.intents.length ? `${model.intents.length} 意图 · ` : ""}${model.global.total} 全局规则`),
  )
  if (ev && ev.games > 0) {
    const wr = ((ev.wins / ev.games) * 100).toFixed(0)
    titleWrap.append(el("span", `badge ${ev.wins / ev.games >= 0.5 ? "ok" : "bad"}`, `实战 ${wr}%（${ev.wins}/${ev.games}）`))
  }
  if (model.v4?.localSearchSummary) {
    titleWrap.append(el("span", `badge ${model.v4.localSearchEnabled ? "ok" : "warn"}`, model.v4.localSearchEnabled ? `局部搜索 ${model.v4.localSearchSummary}` : "局部搜索（禁用）"))
  }
  if (model.v4?.defeatChooseActiveCount) {
    titleWrap.append(el("span", "badge v4-tag", `阵亡补位 ${model.v4.defeatChooseActiveCount}`))
  }
  if (model.v4?.handPolicyCount) {
    titleWrap.append(el("span", "badge v4-tag", `手牌策略 ${model.v4.handPolicyCount}`))
  }
  if (diffBase) {
    const baseTag = diffBase.unit !== tree.unit ? `${diffBase.unit} · ${diffBase.gen}` : diffBase.gen
    titleWrap.append(el("span", "badge", `对比 ← ${baseTag}`))
  }
  left.append(titleWrap)

  const right = el("div", "flow-tb-right")
  const densityBtn = el("button", `btn btn-mini${state.flowCompact ? " is-active" : ""}`, state.flowCompact ? "密度: 极简图标" : "密度: 含短标签")
  densityBtn.type = "button"
  densityBtn.title = "切换节点仅显示图标+微章，还是附带一行动作短标签"

  const zoomOut = el("button", "btn btn-mini", "−")
  zoomOut.type = "button"
  zoomOut.title = "缩小画布"
  const zoomLabel = el("span", "flow-zoom-val", `${Math.round(state.flowZoom * 100)}%`)
  const zoomIn = el("button", "btn btn-mini", "+")
  zoomIn.type = "button"
  zoomIn.title = "放大画布"
  const zoomReset = el("button", "btn btn-mini", "1:1")
  zoomReset.type = "button"
  zoomReset.title = "重置缩放"

  const toTextBtn = el("button", "btn btn-mini", "查看完整文本 ↗")
  toTextBtn.type = "button"
  toTextBtn.addEventListener("click", () => {
    state.view = "tree"
    syncControls()
    updateHash()
    void renderMain()
  })

  right.append(densityBtn, el("div", "flow-zoom-group", zoomOut, zoomLabel, zoomIn, zoomReset), toTextBtn)
  if (onExitCompare) {
    const exitCmpBtn = el("button", "btn btn-mini", "退出并排")
    exitCmpBtn.type = "button"
    exitCmpBtn.addEventListener("click", onExitCompare)
    right.append(exitCmpBtn)
  }
  bar.append(left, right)
  root.append(bar)

  // ── 对比摘要条（当启用了代际对比或跨树并排对比时显示）──
  if (model.diffCounts && diffBase) {
    const dc = model.diffCounts
    const strip = el("div", "flow-diff-strip")
    const baseTitle = crossCompare
      ? `左 ← 右（${diffBase.unit} ${diffBase.gen} → ${tree.unit} ${tree.gen}）`
      : `自动对比 ← ${diffBase.unit !== tree.unit ? `${diffBase.unit} ` : ""}${diffBase.gen}`
    strip.append(el("span", "flow-diff-title", baseTitle))
    const mkCnt = (cls, txt) => el("span", `ccount ${cls}`, txt)
    strip.append(
      mkCnt(`add${dc.added === 0 ? " zero" : ""}`, `＋新增 ${dc.added}`),
      mkCnt(`mod${dc.modified === 0 ? " zero" : ""}`, `~改写 ${dc.modified}`),
      mkCnt(`del${dc.removed === 0 ? " zero" : ""}`, `−删除 ${dc.removed}`),
    )
    if (dc.intentsAdded || dc.intentsChanged || dc.intentsRemoved) {
      strip.append(mkCnt("rsn", `意图 +${dc.intentsAdded}/~${dc.intentsChanged}/−${dc.intentsRemoved}`))
    }
    if (dc.openingChanged) {
      strip.append(mkCnt("pri", `开局变动 ${dc.openingChanged}`))
    }
    const onlyBtn = el("button", `btn btn-mini flow-onlychg-btn${state.onlyChanges ? " is-active" : ""}`, state.onlyChanges ? "✓ 只看变动" : "只看变动")
    onlyBtn.type = "button"
    onlyBtn.addEventListener("click", () => {
      state.onlyChanges = !state.onlyChanges
      const cb = $("opt-onlychanges")
      if (cb) cb.checked = state.onlyChanges
      updateHash()
      onlyBtn.classList.toggle("is-active", state.onlyChanges)
      onlyBtn.textContent = state.onlyChanges ? "✓ 只看变动" : "只看变动"
      applyFilter()
      requestAnimationFrame(drawWires)
    })
    strip.append(onlyBtn)
    root.append(strip)
  }

  // ── 悬停 Popover & 主壳（画布 + 右侧检查抽屉）──
  const shell = el("div", "flow-shell")
  const canvasWrap = el("div", "flow-canvas-wrap")
  const canvas = el("div", "flow-canvas")
  const sizer = el("div", "flow-stage-sizer")
  const board = el("div", `flow-board${state.flowCompact ? " is-compact" : ""}`)
  const wireSvg = svgEl("svg", { class: "flow-wires", "aria-hidden": "true" })
  board.append(wireSvg)

  const popover = el("div", "flow-popover")
  popover.hidden = true
  const inspector = el("aside", "flow-inspector")
  inspector.hidden = true
  root.append(popover)
  shell.append(canvasWrap, inspector)
  canvas.append(sizer)
  sizer.append(board)
  canvasWrap.append(canvas)
  root.append(shell)

  // 注册可点击/悬停节点 payload
  const payloads = new Map()
  let activeNodeEl = null
  let hidePopTimer = null

  const showPopoverFor = (anchor, item) => {
    if (hidePopTimer) {
      clearTimeout(hidePopTimer)
      hidePopTimer = null
    }
    clear(popover)
    popover.append(renderFlowPopoverContent(fmt, item))
    popover.hidden = false
    const ar = anchor.getBoundingClientRect()
    const rr = root.getBoundingClientRect()
    const pw = Math.min(360, window.innerWidth - 24)
    popover.style.maxWidth = `${pw}px`
    const pr = popover.getBoundingClientRect()
    let leftPx = ar.left - rr.left + ar.width / 2 - pr.width / 2
    leftPx = Math.max(8, Math.min(leftPx, rr.width - pr.width - 8))
    let topPx = ar.bottom - rr.top + 8
    if (ar.bottom + pr.height + 16 > window.innerHeight) {
      topPx = Math.max(8, ar.top - rr.top - pr.height - 8)
    }
    popover.style.left = `${Math.round(leftPx)}px`
    popover.style.top = `${Math.round(topPx)}px`
  }

  const scheduleHidePopover = () => {
    if (hidePopTimer) clearTimeout(hidePopTimer)
    hidePopTimer = setTimeout(() => {
      popover.hidden = true
    }, 120)
  }

  const openInspector = (id, triggerEl = null) => {
    const item = payloads.get(id)
    if (!item) return
    state.flowSelectedId = id
    if (activeNodeEl) activeNodeEl.classList.remove("is-selected")
    if (triggerEl) {
      triggerEl.classList.add("is-selected")
      activeNodeEl = triggerEl
    }
    clear(inspector)
    inspector.append(
      renderFlowInspectorContent(fmt, item, tree, {
        onClose: () => {
          state.flowSelectedId = null
          if (activeNodeEl) activeNodeEl.classList.remove("is-selected")
          activeNodeEl = null
          inspector.hidden = true
          shell.classList.remove("has-inspector")
          requestAnimationFrame(drawWires)
        },
        onSwitchToTree: () => {
          state.view = "tree"
          syncControls()
          updateHash()
          void renderMain()
        },
      }),
    )
    inspector.hidden = false
    shell.classList.add("has-inspector")
    popover.hidden = true
    requestAnimationFrame(drawWires)
  }

  const wireInteractive = (nodeEl, id, item) => {
    payloads.set(id, item)
    nodeEl.dataset.flowId = id
    nodeEl.tabIndex = 0
    nodeEl.addEventListener("mouseenter", () => showPopoverFor(nodeEl, item))
    nodeEl.addEventListener("mouseleave", scheduleHidePopover)
    nodeEl.addEventListener("focus", () => showPopoverFor(nodeEl, item))
    nodeEl.addEventListener("blur", scheduleHidePopover)
    nodeEl.addEventListener("click", (e) => {
      e.stopPropagation()
      openInspector(id, nodeEl)
    })
    nodeEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault()
        openInspector(id, nodeEl)
      }
    })
  }

  popover.addEventListener("mouseenter", () => {
    if (hidePopTimer) clearTimeout(hidePopTimer)
  })
  popover.addEventListener("mouseleave", scheduleHidePopover)

  // ── 规则图标块构造 ──
  const buildRuleTile = (item, rankNum = null) => {
    const tile = el("div", `flow-tile act-${item.actionRing}${item.status ? ` is-${item.status}` : ""}${item.shadowedBy != null ? " is-shadowed" : ""}`)
    tile.dataset.text = item.searchText
    if (item.baseSearchText) tile.dataset.baseText = item.baseSearchText
    tile.dataset.action = item.action.kind
    if (item.status) tile.dataset.changed = "1"
    else if (diff) tile.dataset.changed = "0"

    // 主视觉图标区（有 defId 用高清卡面/技能图，角落叠小动作类型 svg；无 defId 用高亮容器包动作 svg）
    const iconBox = el("div", "flow-tile-ico")
    const actTitle = item.action.iconId != null ? `${item.action.label}：${fmt.idName(item.action.iconId)}` : `${item.action.label} ${item.action.parts.join(" ")}`.trim()
    const mainPic = item.action.iconId != null ? cardIcon(item.action.iconId, { size: "lg", title: actTitle }) : null
    if (mainPic) {
      iconBox.append(mainPic)
      const subSvg = svgIcon(item.action.icon, { cls: "flow-tile-subico", size: "sm", title: item.action.label })
      if (subSvg) iconBox.append(subSvg)
    } else {
      iconBox.classList.add("is-svg-only")
      const genericSvgName = item.action.kind === "useSkill" ? "DamageIcon" : item.action.icon
      const actSvg = svgIcon(genericSvgName, { cls: "flow-tile-mainsvg", size: "lg", title: actTitle })
      if (actSvg) iconBox.append(actSvg)
      else iconBox.append(el("span", "flow-tile-fallback", item.action.label.slice(0, 2)))
    }

    const body = el("div", "flow-tile-body")
    const condRow = el("div", "flow-tile-conds")
    if (item.whenBadges.length === 0) {
      const always = el("span", "flow-cond-pill cat-process")
      always.append(svgIcon("TriggerIcon", { size: "sm" }) ?? document.createTextNode(""), el("span", "flow-cond-txt", "恒真"))
      condRow.append(always)
    } else {
      const showN = Math.min(3, item.whenBadges.length)
      for (let i = 0; i < showN; i++) condRow.append(renderCompactBadge(item.whenBadges[i], { fmt }))
      if (item.whenBadges.length > showN) {
        condRow.append(el("span", "flow-cond-more", `+${item.whenBadges.length - showN}`))
      }
    }
    body.append(condRow)

    // 短标签仅在「含短标签」模式下显示（极简图标模式 CSS 隐藏）
    const capText = item.action.parts.join(" ") || item.action.label
    body.append(el("div", "flow-tile-cap", capText))

    const meta = el("div", "flow-tile-meta")
    if (rankNum != null) meta.append(el("span", "flow-tile-rank", `#${rankNum}`))
    else meta.append(el("span", "flow-tile-rank", `P${item.priority}`))
    if (item.hitCount != null) {
      const hc = el("span", `flow-hit-pill${item.hitCount === 0 ? " is-zero" : ""}`, String(item.hitCount))
      hc.title = `命中 ${item.hitCount} 次`
      meta.append(hc)
    }
    if (item.status) {
      const dotCls = item.status === "added" ? "add" : item.status === "removed" ? "del" : "mod"
      meta.append(el("span", `flow-diff-dot ${dotCls}`, item.status === "added" ? "+" : item.status === "removed" ? "−" : "~"))
    }
    if (item.shadowedBy != null) {
      meta.append(el("span", "flow-warn-dot", "⚠"))
    }

    tile.append(iconBox, body, meta)
    wireInteractive(tile, item.uid, { kind: "rule", item })
    return tile
  }

  // ── 阶段 0：开局节点（Opening 分组明确标注：出战 / 留牌 / 换牌 / 重投留骰 / 选牌） ──
  const stageOpening = el("section", "flow-stage flow-stage-opening")
  const opNode = el("div", "flow-opening-card")
  opNode.dataset.wireId = "opening"
  const opHead = el("div", "flow-stage-head")
  opHead.append(svgIcon("HistoryIcon", { size: "sm" }) ?? document.createTextNode(""), el("span", "flow-stage-title", "开局"), el("span", "flow-stage-cnt", `${model.opening.totalCount}`))
  const opStrip = el("div", "flow-opening-strip")
  const addOpSep = () => {
    if (opStrip.childNodes.length) opStrip.append(el("span", "flow-op-sep", ""))
  }

  if (model.opening.chooseActive.length) {
    const grp = el("div", "flow-op-group")
    grp.append(el("span", "flow-op-tag is-active", "出战"))
    for (const e of model.opening.chooseActive.slice(0, 3)) {
      const cname = fmt.idName(e.characterDefId)
      const chip = el("span", "flow-op-chip is-active")
      chip.title = `开局出战角色：${cname}`
      chip.append(cardIcon(e.characterDefId, { size: "sm" }) ?? svgIcon("SwitchActiveIcon", { size: "sm" }) ?? document.createTextNode(cname))
      grp.append(chip)
    }
    if (model.opening.chooseActive.length > 3) grp.append(el("span", "flow-cond-more", `+${model.opening.chooseActive.length - 3}`))
    opStrip.append(grp)
  }

  if (model.opening.mulliganKeep.length) {
    addOpSep()
    const grp = el("div", "flow-op-group")
    grp.append(el("span", "flow-op-tag is-keep", "保留"))
    for (const e of model.opening.mulliganKeep.slice(0, 4)) {
      const k = e.keep
      const chip = el("span", "flow-op-chip is-keep")
      if (k.cardDefId != null) {
        const nm = fmt.idName(k.cardDefId)
        chip.title = `起手保留行动牌：${nm}`
        chip.append(cardIcon(k.cardDefId, { size: "sm" }) ?? svgIcon("ExchangeCard", { size: "sm" }) ?? document.createTextNode(nm))
      } else {
        const tn = TAG_CN[k.cardTag] ?? k.cardTag ?? "行动牌"
        chip.title = `起手保留 ${tn} 类牌`
        chip.append(svgIcon("ExchangeCard", { size: "sm" }) ?? document.createTextNode(""), el("span", null, tn))
      }
      grp.append(chip)
    }
    if (model.opening.mulliganKeep.length > 4) grp.append(el("span", "flow-cond-more", `+${model.opening.mulliganKeep.length - 4}`))
    opStrip.append(grp)
  }

  if (model.opening.mulliganToss.length) {
    addOpSep()
    const grp = el("div", "flow-op-group")
    grp.append(el("span", "flow-op-tag is-toss", "换掉"))
    for (const e of model.opening.mulliganToss.slice(0, 3)) {
      const t = e.toss
      const chip = el("span", "flow-op-chip is-toss")
      if (t.cardDefId != null) {
        const nm = fmt.idName(t.cardDefId)
        chip.title = `起手换掉行动牌：${nm}`
        chip.append(cardIcon(t.cardDefId, { size: "sm" }) ?? svgIcon("SkillAbandonIcon", { size: "sm" }) ?? document.createTextNode(nm))
      } else {
        const tn = TAG_CN[t.cardTag] ?? t.cardTag ?? "换牌"
        chip.title = `起手换掉 ${tn} 类牌`
        chip.append(svgIcon("SkillAbandonIcon", { size: "sm" }) ?? document.createTextNode(""), el("span", null, tn))
      }
      grp.append(chip)
    }
    if (model.opening.mulliganToss.length > 3) grp.append(el("span", "flow-cond-more", `+${model.opening.mulliganToss.length - 3}`))
    opStrip.append(grp)
  }

  if (model.opening.reroll.length) {
    addOpSep()
    const grp = el("div", "flow-op-group")
    grp.append(el("span", "flow-op-tag is-reroll", "重投留骰"))
    const seenReroll = new Set()
    for (const e of model.opening.reroll) {
      const elems = e.keepElements ?? []
      const sig = `${elems.join(",")}:${e.minKeep ?? ""}`
      if (seenReroll.has(sig)) continue
      seenReroll.add(sig)
      const chip = el("span", "flow-op-chip is-dice")
      const elemNames = elems.map((elKey) => ELEMENT_CN[elKey] ?? elKey).join("/")
      chip.title = `投掷阶段重投保留元素骰（非行动牌）：${elemNames}${e.minKeep != null ? `，至少保留 ${e.minKeep} 颗` : ""}`
      for (const elem of elems.slice(0, 3)) {
        const si = svgIcon(ELEMENT_DICE_SVG[elem] ?? "DiceVoid", { size: "sm" })
        if (si) chip.append(si)
      }
      if (e.minKeep != null) chip.append(el("span", "flow-cond-val", `≥${e.minKeep}`))
      grp.append(chip)
      if (seenReroll.size >= 2) break
    }
    opStrip.append(grp)
  }

  if (model.opening.selectCard.length) {
    addOpSep()
    const grp = el("div", "flow-op-group")
    grp.append(el("span", "flow-op-tag is-select", "选牌"))
    for (const e of model.opening.selectCard.slice(0, 3)) {
      const ch = e?.choose ?? {}
      const chip = el("span", "flow-op-chip is-select")
      if (ch.cardDefId != null) {
        const nm = fmt.idName(ch.cardDefId)
        chip.title = `主动选牌：${nm}`
        chip.append(cardIcon(ch.cardDefId, { size: "sm" }) ?? svgIcon("CardCountHintBlue", { size: "sm" }) ?? document.createTextNode(nm))
      } else {
        const tn = TAG_CN[ch.cardTag] ?? ch.cardTag ?? "行动牌"
        chip.title = `主动选牌：${tn} 类`
        chip.append(svgIcon("CardCountHintBlue", { size: "sm" }) ?? document.createTextNode(""), el("span", null, tn))
      }
      grp.append(chip)
    }
    if (model.opening.selectCard.length > 3) grp.append(el("span", "flow-cond-more", `+${model.opening.selectCard.length - 3}`))
    opStrip.append(grp)
  }

  if (!opStrip.childNodes.length) opStrip.append(el("span", "muted", "无开局规则"))
  opNode.append(opHead, opStrip)
  wireInteractive(opNode, "opening:root", { kind: "opening", opening: model.opening, tree })
  stageOpening.append(opNode)
  board.append(stageOpening)

  // ── 阶段 1：意图仲裁梯 / 意图有向图（mesh-dag vs intent-ladder） ──
  const edgeWireSpecs = []
  if (model.intents.length > 0) {
    const intentSec = el("section", `flow-stage flow-stage-intents is-${model.mode}`)
    const secHead = el("div", "flow-stage-label")
    secHead.append(
      svgIcon("TechniqueNormal", { size: "sm" }) ?? document.createTextNode(""),
      el("span", null, model.mode === "mesh-dag" ? "意图状态图（显式转移）" : "意图仲裁层（按 entry_priority 降序）"),
      el("span", "flow-stage-cnt", `${model.intents.length} 个`),
    )
    intentSec.append(secHead)

    const buildIntentCard = (n) => {
      const box = el("div", `flow-intent-node kind-${n.kind ?? "none"}${n.shadowed ? " is-shadowed" : ""}${n.status ? ` is-${n.status}` : ""}`)
      box.dataset.wireId = `intent:${n.id}`

      const head = el("div", "flow-intent-head")
      const ico = svgIcon(n.kindIcon, { size: "sm" })
      if (ico) head.append(ico)
      head.append(el("span", "flow-intent-name", n.label || n.id))
      if (n.phaseClass) head.append(el("span", `phase-badge phase-${n.phaseClass}`, PHASE_CLASS_SHORT[n.phaseClass] ?? n.phaseClass))
      if (n.allowEarlyEndForInitiative) head.append(el("span", "badge v4-tag", "抢先手"))
      head.append(el("span", "flow-intent-ep", `P${n.entryPriority ?? "—"}`))
      if (n.totalHits != null) {
        const hb = el("span", `flow-hit-pill${n.totalHits === 0 ? " is-zero" : ""}`, String(n.totalHits))
        head.append(hb)
      }
      if (n.shadowed || n.unreachable) head.append(el("span", "flow-warn-dot", "⚠"))
      wireInteractive(head, `intent-node:${n.id}`, { kind: "intent", node: n })
      box.append(head)

      if (n.entryWhenBadges.length) {
        const gateRow = el("div", "flow-intent-gate")
        gateRow.append(el("span", "flow-gate-kw", "入口"))
        const maxG = Math.min(3, n.entryWhenBadges.length)
        for (let i = 0; i < maxG; i++) gateRow.append(renderCompactBadge(n.entryWhenBadges[i], { fmt }))
        if (n.entryWhenBadges.length > maxG) gateRow.append(el("span", "flow-cond-more", `+${n.entryWhenBadges.length - maxG}`))
        box.append(gateRow)
      }

      if (n.scriptSteps.length) {
        const strip = el("div", "flow-step-strip")
        for (let idx = 0; idx < n.scriptSteps.length; idx++) {
          if (idx > 0) strip.append(el("span", "flow-step-arrow", "→"))
          const st = n.scriptSteps[idx]
          const chip = el("button", "flow-step-chip")
          chip.type = "button"
          const stPic = st.action.iconId != null ? cardIcon(st.action.iconId, { size: "sm" }) : svgIcon(st.action.icon, { size: "sm" })
          if (stPic) chip.append(stPic)
          chip.append(el("span", null, `${idx + 1}`))
          if (st.hitCount != null) chip.append(el("span", "flow-hit-mini", String(st.hitCount)))
          wireInteractive(chip, `step:${n.id}:${idx}`, { kind: "step", node: n, step: st })
          strip.append(chip)
        }
        box.append(strip)
      }

      if (n.rules.length) {
        const tilesWrap = el("div", "flow-intent-tiles")
        const DIRECT = 4
        for (const rItem of n.rules.slice(0, DIRECT)) tilesWrap.append(buildRuleTile(rItem))
        if (n.rules.length > DIRECT) {
          const moreBox = el("div", "flow-intent-more")
          moreBox.hidden = true
          for (const rItem of n.rules.slice(DIRECT)) moreBox.append(buildRuleTile(rItem))
          const toggleMore = el("button", "btn btn-mini flow-more-btn", `+${n.rules.length - DIRECT} 展开局部规则`)
          toggleMore.type = "button"
          toggleMore.addEventListener("click", (e) => {
            e.stopPropagation()
            moreBox.hidden = !moreBox.hidden
            toggleMore.textContent = moreBox.hidden ? `+${n.rules.length - DIRECT} 展开局部规则` : "收起多余规则"
            requestAnimationFrame(drawWires)
          })
          box.append(tilesWrap, moreBox, toggleMore)
        } else {
          box.append(tilesWrap)
        }
      } else {
        box.append(el("div", "muted flow-empty-mini", "无局部规则"))
      }

      return box
    }

    if (model.mode === "mesh-dag" && model.meshLayout) {
      const colsGrid = el("div", "flow-mesh-cols")
      for (const [, list] of [...model.meshLayout.cols.entries()].sort((a, b) => a[0] - b[0])) {
        const colDiv = el("div", "flow-mesh-col")
        for (const n of list) {
          const rich = model.intents.find((x) => x.id === n.id)
          if (rich) colDiv.append(buildIntentCard(rich))
        }
        colsGrid.append(colDiv)
      }
      intentSec.append(colsGrid)
      for (const e of model.mesh.edges) {
        if (model.mesh.byId.has(e.to)) {
          edgeWireSpecs.push({ from: `intent:${e.from}`, to: `intent:${e.to}`, edge: e, label: `P${e.priority ?? "—"}` })
        }
      }
    } else {
      const ladderRow = el("div", "flow-intent-grid")
      const hub = el("div", "flow-hub-node")
      hub.dataset.wireId = "intent-hub"
      hub.append(svgIcon("TriggerIcon", { size: "sm" }) ?? document.createTextNode(""), el("span", null, "入口仲裁"))
      intentSec.append(hub, ladderRow)
      for (const n of model.intents) {
        ladderRow.append(buildIntentCard(n))
        edgeWireSpecs.push({ from: "intent-hub", to: `intent:${n.id}`, ladder: true })
      }
    }
    board.append(intentSec)
  }

  // ── 阶段 2：Phases（仅当树声明了 phases 时渲染） ──
  if (model.phases.length > 0) {
    const phSec = el("section", "flow-stage flow-stage-phases")
    phSec.dataset.wireId = "phases-sec"
    const phHead = el("div", "flow-stage-label")
    phHead.append(svgIcon("ClockIcon", { size: "sm" }) ?? document.createTextNode(""), el("span", null, "阶段闸（优先于全局）"), el("span", "flow-stage-cnt", `${model.phases.length} 段`))
    phSec.append(phHead)
    for (const ph of model.phases) {
      const pCard = el("div", "flow-phase-card")
      const pTop = el("div", "flow-phase-head")
      pTop.append(el("span", "flow-intent-name", `阶段 ${ph.phaseId}`), el("span", "flow-stage-cnt", `${ph.rules.length} 条`))
      for (const wb of ph.whenBadges.slice(0, 3)) pTop.append(renderCompactBadge(wb, { fmt }))
      pCard.append(pTop)
      const pTiles = el("div", "flow-tiles-row")
      for (const it of ph.rules) pTiles.append(buildRuleTile(it))
      pCard.append(pTiles)
      phSec.append(pCard)
    }
    board.append(phSec)
  }

  // ── 阶段 3：全局兜底主干 + 按动作折叠尾链 ──
  const gSec = el("section", "flow-stage flow-stage-global")
  gSec.dataset.wireId = "global-sec"
  const gHead = el("div", "flow-stage-label")
  gHead.append(
    svgIcon("RoundTurnBlue", { size: "sm" }) ?? document.createTextNode(""),
    el("span", null, "全局决策链（按 priority 升序首条命中生效）"),
    el("span", "flow-stage-cnt", `主干 ${model.global.primaryRules.length} / 共 ${model.global.total}`),
  )
  gSec.append(gHead)

  const primaryGrid = el("div", "flow-tiles-grid")
  model.global.primaryRules.forEach((item, idx) => primaryGrid.append(buildRuleTile(item, idx + 1)))
  if (!model.global.primaryRules.length) primaryGrid.append(el("div", "muted", "（无全局规则）"))
  gSec.append(primaryGrid)

  if (model.global.tailGroups.length > 0) {
    const tailWrap = el("div", "flow-tail-groups")
    for (const tg of model.global.tailGroups) {
      const det = el("details", "flow-tail-details")
      const sum = el("summary", "flow-tail-summary")
      const ico = svgIcon(tg.icon, { size: "sm" })
      if (ico) sum.append(ico)
      sum.append(el("span", "flow-tail-label", tg.label), el("span", "flow-tail-cnt", `${tg.items.length} 条`))
      // 折叠态直接展示前 4 个动作缩略图作为视觉预览
      const prevRow = el("span", "flow-tail-previews")
      const seenPrev = new Set()
      for (const it of tg.items) {
        if (it.action.iconId == null || seenPrev.has(it.action.iconId)) continue
        seenPrev.add(it.action.iconId)
        const pic = cardIcon(it.action.iconId, { size: "sm" })
        if (pic) prevRow.append(pic)
        if (seenPrev.size >= 4) break
      }
      sum.append(prevRow)
      if (tg.totalHits != null) sum.append(el("span", `flow-hit-pill${tg.totalHits === 0 ? " is-zero" : ""}`, `${tg.totalHits} 命中`))
      det.append(sum)
      const gTiles = el("div", "flow-tiles-grid flow-tail-grid")
      for (const it of tg.items) gTiles.append(buildRuleTile(it))
      det.append(gTiles)
      det.addEventListener("toggle", () => requestAnimationFrame(drawWires))
      tailWrap.append(det)
    }
    gSec.append(tailWrap)
  }

  if (model.removedGlobal.length > 0 || model.removedIntents.length > 0) {
    const remCount = model.removedGlobal.length + model.removedIntents.length
    const remDet = el("details", "flow-tail-details is-removed-block")
    const remSum = el("summary", "flow-tail-summary")
    remSum.append(
      el("span", "rbadge del", `− 已删除 ${remCount}`),
      el("span", "flow-tail-label", "相对基准在本代被删除的规则 / 意图"),
    )
    remDet.append(remSum)
    const remBody = el("div", "flow-tiles-grid flow-tail-grid")
    for (const ri of model.removedIntents) {
      const rc = el("div", "flow-tile is-removed")
      rc.append(
        el("div", "flow-tile-ico is-svg-only", svgIcon(INTENT_KIND_ICON[ri.kind] ?? "TechniqueNormal", { size: "lg" }) ?? document.createTextNode("")),
        el("div", "flow-tile-body", el("div", "flow-cond-pill cat-process", `已删意图 ${ri.id}`)),
        el("div", "flow-tile-meta", el("span", "flow-diff-dot del", "−")),
      )
      remBody.append(rc)
    }
    for (const rg of model.removedGlobal) {
      remBody.append(buildRuleTile(rg))
    }
    remDet.append(remBody)
    remDet.addEventListener("toggle", () => requestAnimationFrame(drawWires))
    gSec.append(remDet)
  }

  const fbChip = el("div", "flow-fallback-pill")
  fbChip.append(svgIcon("Exit", { size: "sm" }) ?? document.createTextNode(""), el("span", null, `兜底: ${FALLBACK_CN[model.fallback] ?? model.fallback}`))
  gSec.append(fbChip)
  board.append(gSec)

  // ── SVG 连线绘制（基于 unscaled 本地坐标，缩放时随 board 同步变换）──
  function drawWires() {
    if (!board.isConnected) return
    const w = Math.max(1, board.scrollWidth)
    const h = Math.max(1, board.scrollHeight)
    const zoom = state.flowZoom || 1
    sizer.style.width = `${Math.ceil(w * zoom)}px`
    sizer.style.height = `${Math.ceil(h * zoom)}px`
    board.style.transform = `scale(${zoom})`

    wireSvg.setAttribute("viewBox", `0 0 ${w} ${h}`)
    wireSvg.style.width = `${w}px`
    wireSvg.style.height = `${h}px`
    clear(wireSvg)

    const defs = svgEl("defs")
    const mk = svgEl("marker", { id: markerId, viewBox: "0 0 10 10", refX: "8", refY: "5", markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" })
    mk.append(svgEl("path", { d: "M 0 1 L 9 5 L 0 9 z", class: "flow-arrowhead" }))
    defs.append(mk)
    wireSvg.append(defs)

    const br = board.getBoundingClientRect()
    const byWireId = new Map()
    for (const n of board.querySelectorAll("[data-wire-id]")) byWireId.set(n.dataset.wireId, n)
    const boxOf = (wid) => {
      const node = byWireId.get(wid)
      if (!node) return null
      const r = node.getBoundingClientRect()
      if (r.width === 0 && r.height === 0) return null
      return { x: (r.left - br.left) / zoom, y: (r.top - br.top) / zoom, w: r.width / zoom, h: r.height / zoom }
    }

    const addWire = (d, cls, edgeData = null, labelText = null, labelPos = null) => {
      const path = svgEl("path", { d, class: cls, "marker-end": `url(#${markerId})` })
      if (edgeData) {
        path.style.pointerEvents = "stroke"
        path.style.cursor = "pointer"
        path.addEventListener("click", (e) => {
          e.stopPropagation()
          const id = `edge:${edgeData.from}->${edgeData.to}:${edgeData.idx}`
          payloads.set(id, { kind: "edge", edge: edgeData })
          openInspector(id)
        })
      }
      wireSvg.append(path)
      if (labelText && labelPos) {
        const t = svgEl("text", { x: labelPos.x, y: labelPos.y, class: "flow-wire-label", "text-anchor": "middle" })
        t.textContent = labelText
        wireSvg.append(t)
      }
    }

    // 纵向主脊柱连线（Opening → Intents/Hub → Phases → Global）
    const spineIds = ["opening", byWireId.has("intent-hub") ? "intent-hub" : null, byWireId.has("phases-sec") ? "phases-sec" : null, "global-sec"].filter(
      (id) => id && boxOf(id),
    )
    for (let i = 0; i < spineIds.length - 1; i++) {
      const a = boxOf(spineIds[i])
      const b = boxOf(spineIds[i + 1])
      if (!a || !b) continue
      const x1 = a.x + a.w / 2
      const y1 = a.y + a.h
      const x2 = b.x + b.w / 2
      const y2 = b.y
      const my = (y1 + y2) / 2
      addWire(`M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`, "flow-wire flow-wire-spine")
    }

    // 意图连线（mesh-dag 边 / ladder 分发线）
    for (const spec of edgeWireSpecs) {
      const a = boxOf(spec.from)
      const b = boxOf(spec.to)
      if (!a || !b) continue
      if (spec.ladder) {
        const x1 = a.x + a.w / 2
        const y1 = a.y + a.h
        const x2 = b.x + b.w / 2
        const y2 = b.y
        const my = (y1 + y2) / 2
        addWire(`M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`, "flow-wire flow-wire-ladder")
        continue
      }
      if (spec.from === spec.to) {
        const x = a.x + a.w
        const y = a.y + 24
        addWire(`M ${x} ${y} C ${x + 32} ${y - 24}, ${x + 32} ${y + 24}, ${x} ${y + 12}`, "flow-wire flow-wire-edge", spec.edge, spec.label, { x: x + 26, y: y - 10 })
      } else if (b.x > a.x + a.w * 0.6) {
        const x1 = a.x + a.w
        const y1 = a.y + a.h / 2
        const x2 = b.x
        const y2 = b.y + b.h / 2
        const dx = Math.max(24, (x2 - x1) / 2)
        addWire(`M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`, "flow-wire flow-wire-edge", spec.edge, spec.label, {
          x: (x1 + x2) / 2,
          y: (y1 + y2) / 2 - 5,
        })
      } else {
        const x1 = a.x + a.w / 2
        const y1 = a.y + a.h
        const x2 = b.x + b.w / 2
        const y2 = b.y + b.h
        const yb = Math.max(y1, y2) + 18
        addWire(`M ${x1} ${y1} C ${x1} ${yb}, ${x2} ${yb}, ${x2} ${y2}`, "flow-wire flow-wire-edge is-back", spec.edge, spec.label, {
          x: (x1 + x2) / 2,
          y: yb - 4,
        })
      }
    }
  }

  // ── 交互控制：缩放、密度切换、拖拽平移、Esc 关闭抽屉 ──
  const applyZoom = (z) => {
    state.flowZoom = Math.max(0.6, Math.min(1.5, Number(z.toFixed(2))))
    zoomLabel.textContent = `${Math.round(state.flowZoom * 100)}%`
    drawWires()
  }
  zoomOut.addEventListener("click", () => applyZoom(state.flowZoom - 0.1))
  zoomIn.addEventListener("click", () => applyZoom(state.flowZoom + 0.1))
  zoomReset.addEventListener("click", () => applyZoom(1))
  densityBtn.addEventListener("click", () => {
    state.flowCompact = !state.flowCompact
    board.classList.toggle("is-compact", state.flowCompact)
    densityBtn.textContent = state.flowCompact ? "密度: 极简图标" : "密度: 含短标签"
    densityBtn.classList.toggle("is-active", state.flowCompact)
    requestAnimationFrame(drawWires)
  })

  // 画布空白处按住拖动平移
  let drag = null
  canvasWrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest(".flow-tile, .flow-opening-card, .flow-intent-head, .flow-step-chip, button, summary, details")) return
    drag = { sx: e.clientX, sy: e.clientY, sl: canvasWrap.scrollLeft, st: canvasWrap.scrollTop }
    canvasWrap.classList.add("is-grabbing")
  })
  window.addEventListener("mousemove", (e) => {
    if (!drag) return
    canvasWrap.scrollLeft = drag.sl - (e.clientX - drag.sx)
    canvasWrap.scrollTop = drag.st - (e.clientY - drag.sy)
  })
  window.addEventListener("mouseup", () => {
    if (!drag) return
    drag = null
    canvasWrap.classList.remove("is-grabbing")
  })

  const onKey = (e) => {
    if (!root.isConnected) {
      document.removeEventListener("keydown", onKey)
      return
    }
    if (e.key === "Escape" && !inspector.hidden) {
      state.flowSelectedId = null
      if (activeNodeEl) activeNodeEl.classList.remove("is-selected")
      activeNodeEl = null
      inspector.hidden = true
      shell.classList.remove("has-inspector")
      popover.hidden = true
      requestAnimationFrame(drawWires)
    }
  }
  document.addEventListener("keydown", onKey)

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => requestAnimationFrame(drawWires))
    ro.observe(board)
  }
  requestAnimationFrame(drawWires)

  return root
}

/** 渲染流程图 Hover 轻量提示卡片 */
function renderFlowPopoverContent(fmt, payload) {
  const box = el("div", "flow-pop-inner")
  if (payload.kind === "rule") {
    const { item } = payload
    const head = el("div", "flow-pop-head")
    head.append(actionNode(item.action), el("span", "flow-intent-ep", `P${item.priority}`))
    if (item.hitCount != null) head.append(el("span", `flow-hit-pill${item.hitCount === 0 ? " is-zero" : ""}`, `${item.hitCount} 次命中`))
    box.append(head)
    const conds = el("div", "flow-pop-conds")
    const whens = Array.isArray(item.rule?.when) ? item.rule.when : []
    if (!whens.length) conds.append(el("span", "chip cat-process", "恒真（无条件）"))
    else for (const c of whens) conds.append(chipFor(fmt, c))
    box.append(conds)
    if (item.rule?.reason) {
      const rs = String(item.rule.reason)
      box.append(el("div", "flow-pop-reason", rs.length > 140 ? `${rs.slice(0, 140)}…` : rs))
    }
    box.append(el("div", "flow-pop-foot", "点击节点固定并展开右侧完整详情（含 Diff / Raw JSON）"))
    return box
  }
  if (payload.kind === "intent") {
    const { node } = payload
    box.append(el("div", "flow-pop-head", el("b", null, node.label || node.id), el("span", "flow-intent-ep", `${node.kindLabel} · P${node.entryPriority ?? "—"}`)))
    const conds = el("div", "flow-pop-conds")
    if (!node.entryWhen?.length) conds.append(el("span", "chip cat-process", "入口恒真"))
    else for (const c of node.entryWhen) conds.append(chipFor(fmt, c))
    box.append(conds)
    box.append(el("div", "flow-pop-reason", `局部规则 ${node.rules.length} 条 · 出边 ${node.edges.length} 条`))
    return box
  }
  if (payload.kind === "step") {
    const { node, step } = payload
    box.append(el("div", "flow-pop-head", el("b", null, `${node.id} · 步 ${step.idx + 1}`), actionNode(step.action)))
    const conds = el("div", "flow-pop-conds")
    for (const c of step.checkpoint ?? []) conds.append(chipFor(fmt, c))
    if (conds.childNodes.length) box.append(conds)
    return box
  }
  if (payload.kind === "opening") {
    const { opening } = payload
    box.append(el("div", "flow-pop-head", el("b", null, "赛前开局决策")))
    box.append(
      el(
        "div",
        "flow-pop-reason",
        `选出战 ${opening.chooseActive.length} · 保留 ${opening.mulliganKeep.length} · 换掉 ${opening.mulliganToss.length} · 重投 ${opening.reroll.length}`,
      ),
    )
    return box
  }
  return box
}

/** 渲染流程图点击固定右侧检查器（完整中文 + Diff + 证据 + Raw JSON） */
function renderFlowInspectorContent(fmt, payload, tree, { onClose, onSwitchToTree }) {
  const box = el("div", "flow-insp-inner")
  const top = el("div", "flow-insp-top")
  const titleMap = {
    rule: "规则详情",
    intent: "意图详情",
    step: "脚本步详情",
    opening: "开局规则明细",
    edge: "状态转移边",
  }
  top.append(el("span", "flow-insp-kind", titleMap[payload.kind] ?? "详情"))
  const closeBtn = el("button", "btn btn-mini", "✕")
  closeBtn.type = "button"
  closeBtn.title = "关闭详情面板"
  closeBtn.addEventListener("click", onClose)
  top.append(closeBtn)
  box.append(top)

  if (payload.kind === "rule") {
    const { item } = payload
    const headBadges = el("div", "flow-insp-badges")
    headBadges.append(el("span", "badge", `priority ${item.priority}`))
    if (item.intentId) headBadges.append(el("span", "badge", `意图 ${item.intentId}`))
    if (item.phaseId) headBadges.append(el("span", "badge", `阶段 ${item.phaseId}`))
    if (item.hitCount != null) {
      const hb = hitBadge(
        { [item.hitKey]: item.hitCount },
        item.hitKey,
        item.missCount != null ? { [item.hitKey]: item.missCount } : null,
      )
      if (hb) headBadges.append(hb)
    }
    if (item.status) {
      const [txt, cls] = CHANGE_LABEL[item.status] ?? [item.status, "chg"]
      headBadges.append(el("span", `rbadge ${cls}`, txt))
    }
    if (item.shadowedBy != null) headBadges.append(el("span", "rbadge shadow", "静态遮蔽"))
    box.append(headBadges)

    const actSec = el("div", "flow-insp-sec")
    actSec.append(el("div", "flow-insp-label", "THEN 动作"))
    const actRow = el("div", "rule-line")
    actRow.append(actionNode(item.action))
    if (item.action.target) actRow.append(el("span", "mod", item.action.target))
    for (const m of item.action.mods) actRow.append(el("span", "mod", m))
    actSec.append(actRow)
    const fl = flagLine(item.rule)
    if (fl) actSec.append(fl)
    box.append(actSec)

    const whenSec = el("div", "flow-insp-sec")
    whenSec.append(el("div", "flow-insp-label", `WHEN 全部条件（${(item.rule?.when ?? []).length} 条）`))
    const wList = el("div", "rule-line")
    const addedKeys = new Set((item.delta?.condAdded ?? []).map(conditionKey))
    if (!(item.rule?.when ?? []).length) wList.append(el("span", "chip cat-process", "恒真（无条件）"))
    else
      for (const c of item.rule.when) {
        const cn = chipFor(fmt, c)
        if (addedKeys.has(conditionKey(c))) cn.classList.add("cond-new")
        wList.append(cn)
      }
    for (const c of item.delta?.condRemoved ?? []) {
      const cn = chipFor(fmt, c)
      cn.classList.add("cond-gone")
      wList.append(cn)
    }
    whenSec.append(wList)
    box.append(whenSec)

    if (item.rule?.reason) {
      const rSec = el("div", "flow-insp-sec")
      rSec.append(el("div", "flow-insp-label", "策略理由（reason）"))
      rSec.append(el("p", "reason", item.rule.reason))
      box.append(rSec)
    }

    if (item.delta && deltaHasChanges(item.delta)) {
      const dSec = el("div", "flow-insp-sec")
      dSec.append(el("div", "flow-insp-label", "代际差异（相对基准）"))
      dSec.append(renderRuleDeltaLine(fmt, item.delta))
      box.append(dSec)
    }
    const rawDet = el("details", "stats-details")
    rawDet.append(el("summary", null, "查看原始 Rule JSON"), el("pre", "flow-raw-json", JSON.stringify(item.rule, null, 2)))
    box.append(rawDet)
  } else if (payload.kind === "intent") {
    const { node } = payload
    box.append(el("div", "flow-insp-badges", el("span", "badge", node.kindLabel), el("span", "badge", `entry_priority ${node.entryPriority ?? "—"}`), el("span", "badge", `${node.rules.length} 条局部规则`)))
    const ewSec = el("div", "flow-insp-sec")
    ewSec.append(el("div", "flow-insp-label", "入口条件（entry_when）"))
    const ewRow = el("div", "rule-line")
    if (!node.entryWhen?.length) ewRow.append(el("span", "chip cat-process", "恒真"))
    else for (const c of node.entryWhen) ewRow.append(chipFor(fmt, c))
    ewSec.append(ewRow)
    box.append(ewSec)
    for (const [k, [lbl]] of Object.entries(WINDOW_CN)) {
      const camel = k.replace(/_when$/, "When")
      const conds = node[camel] ?? []
      if (!conds.length) continue
      const ws = el("div", "flow-insp-sec")
      ws.append(el("div", "flow-insp-label", `${lbl}窗口（${k}）`))
      const r = el("div", "rule-line")
      for (const c of conds) r.append(chipFor(fmt, c))
      ws.append(r)
      box.append(ws)
    }
    if (node.edges.length) {
      const es = el("div", "flow-insp-sec")
      es.append(el("div", "flow-insp-label", `出边（${node.edges.length} 条）`))
      for (const e of node.edges) {
        const er = el("div", "rule-line flow-insp-edge")
        er.append(el("span", "badge", `P${e.priority ?? "—"}`), el("span", "kw", `→ ${e.to}`))
        if (!(e.condition ?? []).length) er.append(el("span", "chip cat-process", "恒真"))
        else for (const c of e.condition) er.append(chipFor(fmt, c))
        es.append(er)
      }
      box.append(es)
    }
  } else if (payload.kind === "step") {
    const { node, step } = payload
    box.append(el("div", "flow-insp-badges", el("span", "badge", `意图 ${node.id}`), el("span", "badge", `步序 ${step.idx + 1}`), step.id ? el("span", "badge", step.id) : el("span", "badge", "未命名步")))
    const actSec = el("div", "flow-insp-sec")
    actSec.append(el("div", "flow-insp-label", "步骤动作"), el("div", "rule-line", actionNode(step.action)))
    box.append(actSec)
    const cpSec = el("div", "flow-insp-sec")
    cpSec.append(el("div", "flow-insp-label", "Checkpoint 条件"))
    const row = el("div", "rule-line")
    if (!(step.checkpoint ?? []).length) row.append(el("span", "chip cat-process", "无门限"))
    else for (const c of step.checkpoint) row.append(chipFor(fmt, c))
    cpSec.append(row)
    box.append(cpSec)
  } else if (payload.kind === "edge") {
    const { edge } = payload
    box.append(el("div", "flow-insp-badges", el("span", "badge", `${edge.from} → ${edge.to}`), el("span", "badge", `priority ${edge.priority ?? "—"}`)))
    const cs = el("div", "flow-insp-sec")
    cs.append(el("div", "flow-insp-label", "转移条件（when）"))
    const r = el("div", "rule-line")
    if (!(edge.condition ?? []).length) r.append(el("span", "chip cat-process", "恒真转移"))
    else for (const c of edge.condition) r.append(chipFor(fmt, c))
    cs.append(r)
    box.append(cs)
  } else if (payload.kind === "opening") {
    const { opening } = payload
    for (const [secKey, list, title] of [
      ["chooseActive", opening.chooseActive, "出战角色（chooseActive）"],
      ["mulligan", opening.mulliganKeep, "起手保留（mulligan.keep）"],
      ["mulligan", opening.mulliganToss, "起手换掉（mulligan.toss）"],
      ["reroll", opening.reroll, "骰子重投（reroll）"],
      ["selectCard", opening.selectCard, "主动选牌（selectCard）"],
    ]) {
      if (!list.length) continue
      const secBox = el("div", "flow-insp-sec")
      secBox.append(el("div", "flow-insp-label", title))
      for (const e of list) secBox.append(renderOpeningSummary(fmt, secKey, e))
      box.append(secBox)
    }
  }

  const foot = el("div", "flow-insp-foot")
  const jumpBtn = el("button", "btn btn-mini", "在「决策树」中查看完整上下文 ↗")
  jumpBtn.type = "button"
  jumpBtn.addEventListener("click", onSwitchToTree)
  foot.append(jumpBtn)
  box.append(foot)
  return box
}

function fillSelect(sel, options, value) {
  clear(sel)
  for (const o of options) {
    const opt = document.createElement("option")
    opt.value = o.value
    opt.textContent = o.label
    sel.append(opt)
  }
  if (value != null) sel.value = value
}

function syncControls() {
  const ds = state.data
  const tabV3 = $("tab-v3")
  if (tabV3) tabV3.hidden = !ds?.v3
  if (state.view === "v3" && !ds?.v3) state.view = "tree"
  for (const b of document.querySelectorAll(".seg-btn")) {
    b.classList.toggle("is-on", b.dataset.view === state.view)
  }
  fillSelect($("ctl-dataset"), state.manifest.datasets.map((d) => ({ value: d.id, label: `${d.id}（${d.trees.length} 棵）` })), state.sel.dataset)
  fillSelect($("ctl-model"), (ds?.models ?? []).map((m) => ({ value: m.id, label: m.id })), state.sel.model)
  const units = unitsOf(ds, state.sel.model)
  fillSelect($("ctl-unit"), units.map((u) => ({ value: u, label: unitLabelOf(ds, state.sel.model, u) })), state.sel.unit)
  const layers = layersOf(ds, state.sel.model, state.sel.unit)
  fillSelect(
    $("ctl-layer"),
    layers.map((L) => ({ value: L.key, label: layerLabel(L.layer, L.label, L.tree) })),
    layerKeyOf({ layer: state.sel.layer, label: state.sel.label }),
  )
  const gens = gensOfContext(ds, state.sel)
  fillSelect($("ctl-gen"), gens.map((g) => ({ value: g, label: genOptionLabel(g) })), state.sel.gen)
  const diffValue =
    state.sel.baseMode === "auto" ? "__auto" : state.sel.baseMode === "off" ? "__off" : (state.sel.base ?? "__auto")
  fillSelect(
    $("ctl-diff"),
    [
      { value: "__auto", label: "自动（上一代）" },
      { value: "__off", label: "关闭" },
      ...gens.map((g) => ({ value: g, label: `对比 ${g}` })),
    ],
    diffValue,
  )
  // 并排对比（三种口径，右窗格顶部都会给出「左 → 右」的差异面板）：
  //   ① 同代另一**形态**（V1 ↔ V2）—— mesh-v2-* 实验真正要比的东西
  //   ② 同代同层的**兄弟单元**（off vs on / 各卡组 / 各侧位）—— 手臂 A/B 的读法
  //   ③ 同代另一个**模型**（锦标赛的模型对照）
  const compareOpts = [{ value: "", label: "关闭" }]
  const curTree = findTree(ds, state.sel)
  const twinKey = curTree ? ds?.formPairs?.[`${curTree.formBase}|${curTree.layer}|${curTree.label ?? ""}|${curTree.gen}`]?.[curTree.form === "V1" ? "V2" : "V1"] ?? null : null
  const twin = twinKey ? treesOf(ds).find((x) => x.key === twinKey) : null
  if (twin) compareOpts.push({ value: `form:${twin.key}`, label: `⇄ 与 ${twin.form} 形态并排（同 ${twin.gen} · ${twin.unit}）` })
  const siblings = curTree
    ? treesOf(ds).filter(
        (x) =>
          x.key !== curTree.key &&
          x.model === curTree.model &&
          x.layer === curTree.layer &&
          (x.label ?? null) === (curTree.label ?? null) &&
          x.gen === curTree.gen,
      )
    : []
  for (const s of siblings) compareOpts.push({ value: `unit:${s.key}`, label: `⇄ 与 ${s.unit} 并排（同 ${s.gen}）` })
  for (const m of (ds?.models ?? []).filter((m) => m.id !== state.sel.model)) compareOpts.push({ value: m.id, label: `与 ${m.id} 并排` })
  fillSelect($("ctl-compare"), compareOpts, state.compareTo ?? "")

  const actCounts = new Map()
  for (const t of treesOf(ds)) {
    for (const [k, v] of Object.entries(t.summary.actionMix ?? {})) actCounts.set(k, (actCounts.get(k) ?? 0) + v)
  }
  const fbox = $("ctl-actionfilter")
  clear(fbox)
  for (const [k, v] of [...actCounts.entries()].sort((a, b) => b[1] - a[1])) {
    const b = el("button", `fchip${state.actionFilter.has(k) ? " is-on" : ""}`, `${ACTION_CN[k] ?? k} ${v}`)
    if (state.actionFilter.has(k)) b.style.background = `var(--act-${({ useSkill: "skill", playCard: "card", switchActive: "switch", declareEnd: "end", elementalTuning: "tune" })[k] ?? "end"})`
    b.addEventListener("click", () => {
      if (state.actionFilter.has(k)) state.actionFilter.delete(k)
      else state.actionFilter.add(k)
      syncControls()
      applyFilter()
    })
    fbox.append(b)
  }
}

/**
 * 把 (层, label, 代) 回填成**该 (模型, 单元) 下真实存在的那棵树**。
 *
 * 这一步不可省：`plans` 布局里同一个单元几乎每一层都带 label（`general|ds.d0`、
 * `general|balanced.ds.d0`…），而 `findTree` 要求 label 逐字段相等；硬写
 * `layer = "general"` / `label = null` 时一个都选不中，主面板就报
 * 「未找到匹配的决策树，请检查上方选择。」——实测 41 个数据集里 29 个中招
 * （`skillboost-ab-20260924` 从顶部「数据集」下拉切过去必然空面板）。
 * 当前层/代只要仍真实存在就保留，否则回落到该单元的第一棵树。
 */
function alignSelection() {
  const ds = state.data
  const pool = treesOf(ds).filter((t) => t.model === state.sel.model && t.unit === state.sel.unit)
  const keep =
    pool.find((t) => t.layer === state.sel.layer && (t.label ?? null) === (state.sel.label ?? null) && t.gen === state.sel.gen) ?? pool[0]
  if (!keep) return false
  state.sel.layer = keep.layer
  state.sel.label = keep.label
  state.sel.gen = keep.gen
  return true
}

function resetSelection() {
  const ds = state.data
  state.sel.model = ds.models[0]?.id ?? null
  state.sel.unit = unitsOf(ds, state.sel.model)[0] ?? null
  state.sel.layer = "general"
  state.sel.label = null
  state.sel.gen = gensOfModel(ds, state.sel.model)[0] ?? null
  alignSelection()
  state.sel.base = null
  state.sel.baseMode = "auto"
  state.compareTo = ""
}

function selectTree(t) {
  state.sel.model = t.model
  state.sel.unit = t.unit
  state.sel.layer = t.layer
  state.sel.label = t.label
  state.sel.gen = t.gen
  if (state.view !== "flow") state.view = "tree"
  syncControls()
  renderSidebar()
  updateHash()
  void renderMain()
  window.scrollTo({ top: 0 })
}

/* ────────────────────────── 过滤 ────────────────────────── */

function applyFilter() {
  const q = state.filter.trim().toLowerCase()
  const kinds = state.actionFilter
  for (const card of document.querySelectorAll(".rule-card")) {
    let ok = true
    // 「只看变动」：只留本代改过的规则（data-changed 由 renderChain 按代际匹配写入）
    if (state.onlyChanges && card.dataset.changed !== "1") ok = false
    // 检索面含上一代文本：按旧卡名/旧阈值也能找到被改写的规则
    if (ok && q && !(card.dataset.text ?? "").includes(q) && !(card.dataset.baseText ?? "").includes(q)) ok = false
    if (ok && kinds.size) {
      const act = card.querySelector(".act")
      const kind = act ? [...act.classList].find((c) => ACTION_CN[c]) : null
      if (!kind || !kinds.has(kind)) ok = false
    }
    card.classList.toggle("is-hidden", !ok)
  }
  for (const row of document.querySelectorAll(".rule")) {
    const card = row.querySelector(".rule-card")
    row.style.display = card && card.classList.contains("is-hidden") ? "none" : ""
  }
  // 同步过滤流程图中的动作节点与尾部折叠组
  for (const tile of document.querySelectorAll(".flow-tile")) {
    let ok = true
    if (state.onlyChanges && tile.dataset.changed !== "1") ok = false
    if (ok && q && !(tile.dataset.text ?? "").includes(q) && !(tile.dataset.baseText ?? "").includes(q)) ok = false
    if (ok && kinds.size && (!tile.dataset.action || !kinds.has(tile.dataset.action))) ok = false
    tile.classList.toggle("is-hidden", !ok)
  }
  for (const det of document.querySelectorAll(".flow-tail-details")) {
    if (q || kinds.size || state.onlyChanges) {
      const hasMatch = [...det.querySelectorAll(".flow-tile")].some((t) => !t.classList.contains("is-hidden"))
      if (hasMatch) det.open = true
    }
  }
}

/* ────────────────────────── hash 路由 ────────────────────────── */

function updateHash() {
  const s = state.sel
  const p = new URLSearchParams()
  p.set("view", state.view)
  p.set("ds", s.dataset ?? "")
  p.set("model", s.model ?? "")
  p.set("unit", s.unit ?? "")
  p.set("layer", s.layer ?? "")
  if (s.label) p.set("label", s.label)
  p.set("gen", s.gen ?? "")
  if (s.base) p.set("base", s.base)
  if (s.baseMode && s.baseMode !== "auto") p.set("baseMode", s.baseMode)
  if (state.onlyChanges) p.set("only", "1")
  if (state.compareTo) p.set("cmp", state.compareTo)
  history.replaceState(null, "", `#${p.toString()}`)
}

function readHash() {
  const p = new URLSearchParams(location.hash.replace(/^#/, ""))
  return {
    view: p.get("view") ?? "tree",
    ds: p.get("ds"),
    model: p.get("model"),
    unit: p.get("unit"),
    layer: p.get("layer"),
    label: p.get("label"),
    gen: p.get("gen"),
    base: p.get("base"),
    baseMode: p.get("baseMode"),
    only: p.get("only") === "1",
    cmp: p.get("cmp") ?? "",
  }
}

/* ────────────────────────── 索引保鲜提示 ────────────────────────── */

const INDEX_POLL_MS = 15000

/** 树集合指纹：用来算新增/消失了几棵（不比较正文，只比「有哪些树」） */
function indexSignature(manifest) {
  const keys = []
  for (const ds of manifest?.datasets ?? []) {
    for (const t of ds.trees ?? []) keys.push(`${ds.id}|${t.model}|${t.version}|${t.unit}|${t.layer}|${t.label ?? ""}|${t.gen}`)
  }
  return keys.sort()
}

/**
 * 长开页面自动发现新产物：定时重取 manifest.json。
 * 服务端**不再**在请求路径上做保鲜（慢盘上「判定 + 重建」要让页面卡几分钟），
 * 改成后台判定 + 重建，所以这里同时轮询 index-status.json（纯内存端点，零 I/O），
 * 把「重建中」如实显示出来。变了只弹提示条，不动正在读的树——避免打断阅读。
 */
function startIndexWatch() {
  const banner = el("div", "index-banner")
  banner.hidden = true
  const text = el("span")
  const btn = el("button", "btn btn-mini", "刷新")
  btn.addEventListener("click", () => location.reload())
  banner.append(text, btn)
  document.body.append(banner)

  const baseSet = new Set(indexSignature(state.manifest))
  let shownFor = state.manifest.generatedAt
  let wasRebuilding = false

  const show = (msg, reloadable) => {
    text.textContent = msg
    btn.hidden = !reloadable
    banner.hidden = false
  }

  setInterval(async () => {
    let status = null
    try {
      status = await fetchRaw("./index-status.json")
    } catch {
      status = null  // 旧服务端没有这个端点：退化成只轮询 manifest
    }
    let fresh = null
    try {
      fresh = await fetchRaw("./manifest.json")
    } catch {
      fresh = null
    }

    const finishedRebuild = wasRebuilding && status && !status.rebuilding
    wasRebuilding = Boolean(status?.rebuilding)
    if (status?.rebuilding) {
      show("索引重建中（后台进行，页面照常可用；完成后自动提示）· ", false)
      return
    }

    if (fresh?.generatedAt && fresh.generatedAt !== shownFor) {
      shownFor = fresh.generatedAt
      const freshSet = new Set(indexSignature(fresh))
      const added = [...freshSet].filter((k) => !baseSet.has(k)).length
      const removed = [...baseSet].filter((k) => !freshSet.has(k)).length
      if (added || removed) {
        show(`索引已更新：新增 ${added} 棵 / 移除 ${removed} 棵决策树 · `, true)
        return
      }
    }
    if (finishedRebuild) show("索引重建已完成 · ", true)
  }, INDEX_POLL_MS)
}

/* ────────────────────────── 初始化 ────────────────────────── */

function applyTheme(mode) {
  state.theme = mode === "light" || mode === "dark" ? mode : "auto"
  if (state.theme === "auto") delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = state.theme
  const btn = $("btn-theme")
  if (btn) btn.textContent = `主题: ${state.theme === "dark" ? "深色" : state.theme === "light" ? "浅色" : "自动"}`
  try {
    localStorage.setItem("gitcg-viewer-theme", state.theme)
  } catch {
    /* 忽略无 storage 环境 */
  }
}

function syncTopbarHeight() {
  const tb = $("topbar")
  if (!tb) return
  const h = Math.ceil(tb.getBoundingClientRect().height)
  if (h > 0) document.documentElement.style.setProperty("--topbar-h", `${h}px`)
}

export async function init() {
  try {
    applyTheme(localStorage.getItem("gitcg-viewer-theme") ?? "auto")
  } catch {
    applyTheme("auto")
  }
  syncTopbarHeight()
  if (typeof ResizeObserver !== "undefined" && $("topbar")) {
    new ResizeObserver(syncTopbarHeight).observe($("topbar"))
  }

  const loading = $("loading")
  try {
    state.manifest = await fetchRaw("./manifest.json")
    const namesDoc = await fetchRaw("./names.json")
    state.names = namesDoc.names ?? {}
    try {
      state.shareId = await fetchRaw("./share-id.json")
    } catch {
      state.shareId = {}
    }
  } catch (err) {
    clear(loading)
    loading.className = "error"
    loading.textContent = `无法加载 manifest.json / names.json：${err.message}。请用 node scripts/plan-tree-viewer/serve.mjs 起本地服务后再访问（file:// 会被 CORS 拦截）。`
    return
  }
  state.fmt = createFormatters(state.names)
  // 图标资产清单（manifest.assets；旧索引没有这个键 → 全部退化为纯文字）
  state.assetCards = new Set(state.manifest.assets?.cards ?? [])
  state.assetSvg = new Set(state.manifest.assets?.svg ?? [])

  const h = readHash()
  const ds = state.manifest.datasets.find((d) => d.id === h.ds) ?? state.manifest.datasets[0]
  state.data = ds
  state.view =
    h.view === "overview"
      ? "overview"
      : h.view === "timeline"
        ? "timeline"
        : h.view === "flow"
          ? "flow"
          : h.view === "v3" && ds?.v3
            ? "v3"
            : "tree"

  const model = ds.models.some((m) => m.id === h.model) ? h.model : ds.models[0]?.id
  const unit = unitsOf(ds, model).includes(h.unit) ? h.unit : unitsOf(ds, model)[0]
  const layerKey = h.layer === "general" ? "general" : "single"
  const label = h.label ?? null
  const layers = layersOf(ds, model, unit)
  const pick = layers.find((L) => L.layer === layerKey && (L.label ?? null) === label) ?? layers[0]
  const gens = gensOfModel(ds, model)
  // 默认「从 r1 起自动对比上一代」；hash 里的 baseMode/base 可覆盖（分享链接复现同一视图）
  state.sel = {
    dataset: ds.id,
    model,
    unit,
    layer: pick?.layer ?? "general",
    label: pick?.label ?? null,
    gen: gens.includes(h.gen) ? h.gen : gens[0],
    base: gens.includes(h.base) ? h.base : null,
    baseMode: h.baseMode === "off" ? "off" : h.baseMode === "manual" && gens.includes(h.base) ? "manual" : "auto",
  }
  // hash / 默认值给的 (层, label, 代) 组合可能不存在（分享链接换数据集后失效、
  // 旧链接指向已删的层）——兜一次，绝不让主面板停在「未找到匹配的决策树」。
  alignSelection()
  state.onlyChanges = Boolean(h.only)
  const onlyCb = $("opt-onlychanges")
  if (onlyCb) onlyCb.checked = state.onlyChanges
  for (const b of document.querySelectorAll(".seg-btn")) {
    b.classList.toggle("is-on", b.dataset.view === state.view)
  }
  state.compareTo = h.cmp ?? ""

  clear(loading)
  renderLegend()
  bindControls()
  syncControls()
  renderSidebar()
  await renderMain()
  updateHash()
  startIndexWatch()
}

function bindControls() {
  $("ctl-dataset").addEventListener("change", (e) => {
    state.data = state.manifest.datasets.find((d) => d.id === e.target.value)
    state.sel.dataset = state.data.id
    resetSelection()
    syncControls()
    renderSidebar()
    renderMain()
  })
  $("ctl-model").addEventListener("change", (e) => {
    state.sel.model = e.target.value
    state.sel.unit = unitsOf(state.data, state.sel.model)[0]
    const L = layersOf(state.data, state.sel.model, state.sel.unit)[0]
    state.sel.layer = L?.layer ?? "general"
    state.sel.label = L?.label ?? null
    state.sel.gen = gensOfModel(state.data, state.sel.model)[0]
    alignSelection()
    state.compareTo = ""
    syncControls()
    renderSidebar()
    updateHash()
    renderMain()
  })
  $("ctl-unit").addEventListener("change", (e) => {
    state.sel.unit = e.target.value
    const L = layersOf(state.data, state.sel.model, state.sel.unit)[0]
    state.sel.layer = L?.layer ?? "general"
    state.sel.label = L?.label ?? null
    alignSelection()
    syncControls()
    renderSidebar()
    updateHash()
    renderMain()
  })
  $("ctl-layer").addEventListener("change", (e) => {
    const [layer, label] = e.target.value.split("|")
    state.sel.layer = layer
    state.sel.label = label ?? null
    syncControls()
    renderSidebar()
    updateHash()
    renderMain()
  })
  $("ctl-gen").addEventListener("change", (e) => {
    state.sel.gen = e.target.value
    // 手动基准在切换代后可能不适用（如切到 r0），回落到自动（上一代）
    if (state.sel.baseMode === "manual" && !gensOfContext(state.data, state.sel).includes(state.sel.base)) {
      state.sel.baseMode = "auto"
      state.sel.base = null
    }
    syncControls()
    renderSidebar()
    updateHash()
    renderMain()
  })
  $("ctl-diff").addEventListener("change", (e) => {
    const v = e.target.value
    if (v === "__auto") {
      state.sel.baseMode = "auto"
      state.sel.base = null
    } else if (v === "__off") {
      state.sel.baseMode = "off"
      state.sel.base = null
    } else {
      state.sel.baseMode = "manual"
      state.sel.base = v
    }
    updateHash()
    renderMain()
  })
  $("ctl-compare").addEventListener("change", (e) => {
    state.compareTo = e.target.value
    updateHash()
    renderMain()
  })
  $("ctl-search").addEventListener("input", (e) => {
    state.filter = e.target.value
    applyFilter()
  })
  $("opt-rawids").addEventListener("change", (e) => {
    state.showRawIds = e.target.checked
    state.fmt.setRawIds(state.showRawIds)
    renderMain()
  })
  $("opt-reasons").addEventListener("change", (e) => {
    state.showReasons = e.target.checked
    document.body.classList.toggle("hide-reasons", !e.target.checked)
  })
  $("opt-onlychanges").addEventListener("change", (e) => {
    state.onlyChanges = e.target.checked
    updateHash()
    renderMain()
  })
  $("opt-hits").addEventListener("change", (e) => {
    state.showHits = e.target.checked
    renderMain()
  })
  $("opt-diff").addEventListener("change", (e) => {
    state.diffOn = e.target.checked
    renderMain()
  })
  $("btn-expand").addEventListener("click", () => {
    for (const s of document.querySelectorAll(".section")) s.classList.remove("collapsed")
    for (const d of document.querySelectorAll(".flow-tail-details")) d.open = true
    for (const m of document.querySelectorAll(".flow-intent-more")) m.hidden = false
  })
  $("btn-collapse").addEventListener("click", () => {
    for (const s of document.querySelectorAll(".section")) s.classList.add("collapsed")
    for (const d of document.querySelectorAll(".flow-tail-details")) d.open = false
    for (const m of document.querySelectorAll(".flow-intent-more")) m.hidden = true
  })
  $("btn-print").addEventListener("click", () => window.print())
  // 手动导入：按钮 + 文件选择 + 整页拖放（索引没覆盖到的计划也能直接看）
  initImportUI()
  const toggleSidebar = () => {
    const layout = document.querySelector(".layout")
    if (window.innerWidth <= 900) {
      layout.classList.toggle("sidebar-open-mobile")
    } else {
      state.sidebarCollapsed = !state.sidebarCollapsed
      layout.classList.toggle("sidebar-collapsed", state.sidebarCollapsed)
    }
  }
  $("btn-sidebar-toggle")?.addEventListener("click", toggleSidebar)
  $("btn-topbar-sidebar")?.addEventListener("click", toggleSidebar)
  $("btn-theme")?.addEventListener("click", () => {
    const next = state.theme === "auto" ? "light" : state.theme === "light" ? "dark" : "auto"
    applyTheme(next)
  })
  $("nav-filter")?.addEventListener("input", (e) => {
    state.navFilter = e.target.value
    renderSidebar()
  })
  for (const b of document.querySelectorAll(".seg-btn")) {
    b.addEventListener("click", () => {
      for (const x of document.querySelectorAll(".seg-btn")) x.classList.remove("is-on")
      b.classList.add("is-on")
      state.view = b.dataset.view
      updateHash()
      void renderMain()
    })
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void init())
  else void init()
}
