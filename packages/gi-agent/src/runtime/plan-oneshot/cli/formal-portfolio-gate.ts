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
 * 受控恢复（2026-11-06，用户批准 B）：reflect 的候选 portfolio 在向模型报告 passed 之前，
 * 追加一次**与 tournament 正式门完全相同**的校验——把 general + singles 写成临时
 * PlanPortfolioV1，再调用 `loadPortfolioWithValidation`（版本数据、card_tag 闭集、
 * 单层 priority、对手绑定等全部同款；错误文本与正式门一致，含精确字段路径）。
 *
 * 只由 `--formal-gate-feedback on` 启用（tournament 仅对 RECOVERY-reflect-turns.json
 * 声明的 r1 缺失单元传入）；缺省 off 时该模块不被调用，legacy 行为逐字节不变。
 * 本模块只做校验反馈：不修改计划内容、不把非法值自动替换成合法值、不放宽任何硬门。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadPortfolioWithValidation, type PlanPortfolioV1 } from "../portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

export interface FormalGatePortfolio {
  general: GamePlanV1
  singles: ReadonlyArray<{ label: string; opponentDeckCode: string; plan: GamePlanV1 }>
}

/**
 * 返回正式门会拒绝的问题行（空数组 = 通过）。文本来自 `loadPortfolioWithValidation`
 * 的异常消息（已去掉临时目录前缀，保留 `<what>` 与精确字段路径，如
 * `general rules[15].then.card_tag: unknown card_tag "场地" ...`）。
 */
export async function formalPortfolioGateIssues(portfolio: FormalGatePortfolio): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), "reflect-formal-gate-"))
  try {
    await writeFile(join(dir, "general.json"), JSON.stringify(portfolio.general), "utf-8")
    const singles: PlanPortfolioV1["singles"] = []
    for (const [index, single] of portfolio.singles.entries()) {
      const ref = `single.${index}.json`
      await writeFile(join(dir, ref), JSON.stringify(single.plan), "utf-8")
      singles.push({ opponentDeckCode: single.opponentDeckCode, label: single.label, planRef: ref })
    }
    const manifest: PlanPortfolioV1 = {
      version: "PlanPortfolioV1",
      generalPlan: "general.json",
      singles,
    }
    await writeFile(join(dir, "portfolio.json"), JSON.stringify(manifest), "utf-8")
    try {
      await loadPortfolioWithValidation(join(dir, "portfolio.json"))
      return []
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return message
        .replaceAll(dir, "<candidate>")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
