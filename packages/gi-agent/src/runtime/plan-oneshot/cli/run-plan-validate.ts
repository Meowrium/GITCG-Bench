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
 * plan:validate — 校验 GamePlanV1 JSON（设计文档组件 A/F）。
 *
 * 用法：pnpm run plan:validate -- <plan.json> [--sequence-fields on|off] [--option-sequences on|off]
 * 退出码：0 合法；1 非法或文件不可读。
 *
 * `--sequence-fields`（2026-09-14，F5）：缺省 on。off = 序列设施控制臂——F1/F2/F3
 * 新字段（plan.flag/turnFlag/动作史/实体字段）、DecisionRuleV1 的 sets/setsTurn、
 * anyOf 析取形状全部按未知字段/未知键报错（author / reflect 的路径校验同口径）。
 * 注意 plan:batch 的装载校验**不**接该旗标（恒默认 on，旧产物与新树都能批跑）。
 *
 * `--option-sequences`（2026-09-30，方案 B P1）：**缺省 off**。off = `PlanIntentV2.script`
 * 按**未知键**拒收（与 sets / anyOf 同一条 issue 通道，规格 §3.5 #21）；on = 放行含脚本
 * 的 GamePlanV2 树。注意 plan:batch 的装载校验**不**接该旗标（恒默认 true ⇒ 含脚本的新树
 * 与既有旧产物都能批跑，这是 A/B 对照实验的前提，规格 §6.2）。
 *
 * 2026-09-20（工具链审计修复批）两项：
 * - **F9 旗标健壮性**：未知旗标 / 多余位置参数**报错退出**（`unknown flag: --xxx`）。
 *   此前走 `argv.indexOf` 静默忽略——拼错旗标（如 `--decison-discipline`）会让某个
 *   "实验处理臂"静默跑成控制臂。解析收敛到可单测的 `parseValidateArgs`（CLI 薄壳只做
 *   IO），与 plan:gate / plan:select / plan:arena 的严格解析同口径；
 * - **B8 planId 机检**：重算 `computePlanId` 与文件声明值比对，不一致给**一行 warning
 *   （不阻断）**——与 `cli/plan-landing.ts` 的「文件内 planId 与文件内容一致」不变量
 *   描述对齐（手改 planId / 旧口径产物 / 只补写 sampling 的文件都会在这里现形）。
 *
 * **能力边界（消费方必读）**：本命令**只跑 `validateGamePlan`**（结构 / 闭集字段 /
 * 优先级唯一性 / 存在性），**不跑** `lintPlan`（fields-lint）——`then.skill_def_id`
 * 存在性、卡面费用/HP/伤害校核、重复模式、序列链、意图网等 finding 都不在 "OK" 的
 * 语义内，故 **OK ≠ 树没坏**（口径见 `packages/gi-agent/AGENTS.md` 的 plan:validate 行）。
 */

import { readFile } from "node:fs/promises"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { validateGamePlan, computePlanId, type GamePlanV1 } from "../index.js"
import { parseGameVersion } from "../version.js"
import { parseOptionSequencesMode, parseSequenceFieldsMode, type OptionSequencesMode, type SequenceFieldsMode } from "./plan-prompts.js"

const USAGE = "usage: pnpm run plan:validate -- <plan.json> [--sequence-fields on|off] [--option-sequences on|off]"

/** CLI 参数（`parseValidateArgs` 的输出；纯数据，便于单测） */
export interface ValidateCliArgs {
  planPath: string
  sequenceFields: SequenceFieldsMode
  /** `--option-sequences`（方案 B P1）：缺省 "off" = `intent.script` 按未知键拒收 */
  optionSequences: OptionSequencesMode
}

/**
 * 纯函数：解析 plan:validate 的 argv。**未知旗标 / 多余位置参数一律抛错**（F9，
 * 2026-09-20；抛出的 message 已带用法行，调用方 console.error 后 exit 1）。
 */
export function parseValidateArgs(argv: readonly string[]): ValidateCliArgs {
  const args = argv.filter((a) => a !== "--")
  let planPath: string | undefined
  let sequenceFields: SequenceFieldsMode = "on"
  let optionSequences: OptionSequencesMode = "off"
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--sequence-fields") {
      try {
        sequenceFields = parseSequenceFieldsMode(args[++i])
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`)
      }
    } else if (a === "--option-sequences") {
      try {
        optionSequences = parseOptionSequencesMode(args[++i])
      } catch (e) {
        throw new Error(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`)
      }
    } else if (a.startsWith("--")) {
      throw new Error(`unknown flag: ${a}\n${USAGE}`)
    } else if (planPath === undefined) {
      planPath = a
    } else {
      throw new Error(`unexpected positional argument: ${a}\n${USAGE}`)
    }
  }
  if (planPath === undefined) throw new Error(USAGE)
  return { planPath, sequenceFields, optionSequences }
}

async function main() {
  let args: ValidateCliArgs
  try {
    args = parseValidateArgs(process.argv.slice(2))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  const { planPath, sequenceFields, optionSequences } = args

  let plan: GamePlanV1
  try {
    plan = JSON.parse(await readFile(planPath, "utf-8")) as GamePlanV1
  } catch (e) {
    console.error(`failed to read/parse ${planPath}: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }

  let deck: { characters: number[]; cards: number[] }
  try {
    deck = DEFAULT_ASSETS_MANAGER.decode(plan.context?.deckCode ?? "")
  } catch (e) {
    console.error(`failed to decode context.deckCode: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }

  // 与 batch-runner 的 loadPlanWithValidation 一致：known_deck 解对手分享码、
  // mirror 用自身牌表，使 hasCardP 等对手牌表语义校验在 CLI 下同样生效；
  // 计划声明 gameVersion 时用该版本数据做存在性校验（V1 版本钉扎）。
  const opp = plan.context?.opponent
  let opponentDeck: { characters: number[]; cards: number[] } | undefined
  try {
    opponentDeck = opp?.kind === "mirror" ? deck
      : opp?.kind === "known_deck"
        ? DEFAULT_ASSETS_MANAGER.decode(opp.deckCode)
        : undefined
  } catch (e) {
    console.error(`failed to decode opponent deckCode: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }

  let declaredVersion: ReturnType<typeof parseGameVersion>
  try {
    declaredVersion = parseGameVersion(plan.context?.gameVersion)
  } catch (e) {
    console.error(`invalid context.gameVersion: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
  const data = declaredVersion === undefined ? undefined : getData(declaredVersion)

  const result = validateGamePlan(plan, {
    deck,
    opponentDeck,
    ...(data !== undefined ? { data } : {}),
  }, {
    sequenceFields: sequenceFields === "on",
    optionSequences: optionSequences === "on",
  })
  console.log(`gameVersion: ${declaredVersion ?? CURRENT_VERSION}（计划声明：${plan.context?.gameVersion ?? "未声明"}）`)
  console.log(`sequenceFields: ${sequenceFields}（--sequence-fields ${sequenceFields}；off = 新字段/sets/anyOf 按未知字段拒收）`)
  console.log(`optionSequences: ${optionSequences}（--option-sequences ${optionSequences}；off = intent.script 按未知键拒收，on = 放行含脚本的 GamePlanV2 树）`)
  // B8（2026-09-20）：planId 机检——内容寻址 id 与文件声明值不一致**只 warning**
  // （不阻断：旧口径产物 / 手改 planId / 只补写 sampling 的文件都会命中，见文件头）。
  const computedPlanId = computePlanId(plan)
  console.log(`computedPlanId: ${computedPlanId} (file claims: ${plan.planId})`)
  if (typeof plan.planId === "string" && plan.planId.length > 0 && computedPlanId !== plan.planId) {
    console.log(`  [warning] planId: file claims ${plan.planId} but the content-addressed id is ${computedPlanId} — lineage / 内容寻址不变量已失配（不阻断校验）`)
  }
  // P2-4 收尾：salvage 产物（turn_cap_draft 兜底落盘，非模型定稿）提示——不阻断校验，
  // 口径见 docs/oracle-free-harness-metrics.md §7.1（planWritten/salvage）
  if (plan.sampling?.salvage === true) {
    console.log(`⚠️ sampling.salvage=true —— 该计划是 turn_cap_draft 兜底落盘产物（非模型定稿）`)
  }
  const warningsText = result.warnings.map((w) => `  [warning] ${w.path}: ${w.message}`).join("\n")
  if (result.ok) {
    console.log(`OK: plan is valid${warningsText ? `\n${warningsText}` : ""}`)
    return
  }
  console.log(`INVALID: ${result.issues.length} issue(s)${warningsText ? `\n${warningsText}` : ""}`)
  for (const issue of result.issues) {
    console.log(`  [${issue.repairable ? "repairable" : "fatal"}] ${issue.path}: ${issue.message}`)
  }
  process.exit(1)
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 与 `run-plan-gate.ts` / `run-plan-select.ts` / `run-plan-arena.ts` 同一守卫写法。
 */
const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  await main()
}
