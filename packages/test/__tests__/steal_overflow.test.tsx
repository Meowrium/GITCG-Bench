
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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import { setup, Character, State, Card, Equipment } from "#test";
import { test, expect } from "vitest";
import { Yumkasaurus } from "@gi-tcg/data/internal/cards/equipment/techniques";
import { AbundantPhlogiston } from "@gi-tcg/data/internal/cards/event/other";
import { FlamestriderSoaringAscent } from "@gi-tcg/data/internal/characters/pyro/mavuika";

// backport 上游 c9531270 (#965)：stealHandCard 溢出闸判的是行窃方手牌、
// 从行窃方移除（旧代码判/删被偷方，绕过 insertHandCard 的 10 张上限）。
test("steal hand card: overflow removes the stolen card from the thief", async () => {
  const c = setup(
    <State>
      <Character my active>
        <Equipment def={Yumkasaurus} />
      </Character>
      <Character opp active />
      {/* 行窃方手牌恰好满 10 张（maxHandsCount 默认值） */}
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card my def={AbundantPhlogiston} />
      <Card opp def={FlamestriderSoaringAscent} />
      <Card pile opp def={AbundantPhlogiston} />
    </State>,
  );
  // 钩物巧技（3130021）：窃取费用最高的对方手牌，然后对手抓 1 张
  await c.me.skill(3130021);
  const [myPlayer, oppPlayer] = c.game.state.players;
  // 行窃方 11 > 10 触发溢出：偷来的牌被移除（reason: overflow），手牌保持 10 张
  expect(myPlayer.hands.length).toBe(10);
  expect(
    myPlayer.hands.some((h) => h.definition.id === FlamestriderSoaringAscent.id),
  ).toBe(false);
  // 对手按牌面抓 1 张补偿
  expect(oppPlayer.hands.length).toBe(1);
});
