// Copyright (C) 2026 Meowrium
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

import { expect, test } from "vitest";
import { setup, Character, State } from "#test";
import {
  DivineMarksmanship,
  Venti,
} from "@gi-tcg/data/internal/characters/anemo/venti";
import { Sucrose } from "@gi-tcg/data/internal/characters/anemo/sucrose";
import { Kaeya } from "@gi-tcg/data/internal/characters/cryo/kaeya";
import { Diluc } from "@gi-tcg/data/internal/characters/pyro/diluc";

/**
 * 回归：收官斩杀（打空对方血条的最后一击）必须在 round skill log 中留有技能归属。
 *
 * `finalizeSkill` 原先在 `ended()` 检查之后才 `pushRoundSkillLog`；而收官一击会在
 * **技能自身效果结算期间**把 phase 置为 gameEnd（`builder/context/skill.ts` 的伤害处理里
 * `changePhase → gameEnd`），于是 `ended()` 为真、提前 return，该技能从未被记入日志。
 * 后果 = L0 事件归因拿不到收官一击的 skillId（落 `other` 桶）。
 */
test("收官斩杀：打空对方血条的最后一击仍记入 round skill log", async () => {
  const c = setup(
    <State>
      <Character my active def={Venti} />
      <Character opp active def={Kaeya} health={1} />
      <Character opp def={Diluc} alive={0} />
      <Character opp def={Sucrose} alive={0} />
    </State>,
  );

  // 对方另两名角色已倒下 ⇒ 这一击打空出战角色血条即终结对局。
  // 对局在技能结算期间进入 gameEnd，`TestController` 会以「Game ended, no more action」
  // 拒绝下一次 `stepToNextAction`；吞掉该拒绝后直接检查终态。
  await c.me.skill(DivineMarksmanship).catch(() => void 0);

  expect(c.state.phase).toBe("gameEnd");
  expect(c.state.winner).toBe(0);
  expect(c.state.players[0].roundSkillLog.get(Venti)).toEqual([
    DivineMarksmanship,
  ]);
});

/** 对照组：非收官路径的 round skill log 语义不变（每使用一次主动技能记一条）。 */
test("非收官路径：round skill log 仍逐次记录", async () => {
  const c = setup(
    <State>
      <Character my active def={Venti} />
      <Character opp active def={Kaeya} />
    </State>,
  );

  await c.me.skill(DivineMarksmanship);

  expect(c.state.phase).not.toBe("gameEnd");
  expect(c.state.players[0].roundSkillLog.get(Venti)).toEqual([
    DivineMarksmanship,
  ]);
});
