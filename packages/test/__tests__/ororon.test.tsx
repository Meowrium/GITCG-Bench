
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

import { setup, Character, State, $ } from "#test";
import { test } from "vitest";
import { Ororon, NightsSling } from "@gi-tcg/data/internal/characters/electro/ororon";

// backport 上游 1228106a (#811, fix Ororon's passive)：角色定义补
// `.associateNightsoul(NightsoulsBlessing)`——缺失时 gainNightsoul 被静默吞掉，
// 欧洛伦夜魂机制整体失效。
test("ororon enters nightsouls blessing after dealing electro damage", async () => {
  const c = setup(
    <State>
      <Character my active def={Ororon} />
      <Character opp active />
    </State>,
  );
  // 夜影散射（14162，雷伤）→ 被动 14164「我方造成雷/水伤后获得 1 点夜魂值」
  await c.me.skill(NightsSling);
  c.expect($.my.typeStatus.tag("nightsoulsBlessing")).toHaveVariable({
    nightsoul: 1,
  });
});
