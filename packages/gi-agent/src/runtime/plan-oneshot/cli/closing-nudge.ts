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
 * 受控恢复（2026-11-06 用户批准 B3）：r1 缺失单元的收尾提示。
 *
 * 仅在 **工作树已通过 tournament 正式门** 且剩余轮次 ≤2 时追加；只改反馈文本，
 * 不自动 final、不代替模型产出 verdict、不修改计划、不放宽任何硬门（salvage 仍拒绝）。
 * 工作树未通过正式门 ⇒ 返回 null（继续给真实错误，不诱导提交无效 final）。
 * 纯函数，便于单测；缺省（未启用 recovery）根本不会被调用 ⇒ legacy 逐字节不变。
 */
export interface ClosingNudgeInput {
  /** 本回合结束后还剩多少轮（0 = 本回合是最后一轮） */
  remaining: number
  /** 当前工作树是否通过 tournament 正式门（recvorey 的 --formal-gate-feedback 结果） */
  formalGatePassed: boolean
}

export const CLOSING_NUDGE_NEXT_TURN = "Closing requirement: the merged working tree already passes the tournament's formal validation. Submit the bare final command on your next turn (`{\"action\":\"final\"}` with no payload; the merged tree is what gets landed). Further patch rounds risk ending at the turn cap, which is rejected as salvage."

export const CLOSING_NUDGE_LAST_TURN = "This is your LAST turn (0 turns remain after it): submit `{\"action\":\"final\"}` now with no payload (bare final is enough; the merged tree is what gets landed). Any patch this turn will end the session without a final and the artifact is rejected as salvage."

export function closingNudgeText(input: ClosingNudgeInput): string | null {
  if (!input.formalGatePassed) return null
  if (input.remaining > 2) return null
  if (input.remaining <= 0) return CLOSING_NUDGE_LAST_TURN
  return CLOSING_NUDGE_NEXT_TURN
}
