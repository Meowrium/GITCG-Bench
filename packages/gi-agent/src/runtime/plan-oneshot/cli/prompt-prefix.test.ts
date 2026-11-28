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

import { describe, expect, it } from "vitest"
import { applyPromptPrefix, readPromptPrefix } from "./prompt-prefix.js"

describe("readPromptPrefix（--prompt-prefix 解析层）", () => {
  it("带旗标时取出注入文本（含空格与非 ASCII）", () => {
    const args = ["--deck", "AAA", "--prompt-prefix", "鲸鱼娘妈妈！", "--out", "o.json"]
    expect(readPromptPrefix(args)).toBe("鲸鱼娘妈妈！")
  })

  it("带空格的注入文本不被二次切分（argv 已是切分后的数组）", () => {
    expect(readPromptPrefix(["--prompt-prefix", "hello whale mama"])).toBe("hello whale mama")
  })

  it("缺省旗标 → undefined（对照臂零注入）", () => {
    expect(readPromptPrefix(["--deck", "AAA", "--out", "o.json"])).toBeUndefined()
  })

  it("旗标存在但无取值 / 空串 → undefined（安全退化，不注入空行）", () => {
    expect(readPromptPrefix(["--prompt-prefix"])).toBeUndefined()
    expect(readPromptPrefix(["--prompt-prefix", ""])).toBeUndefined()
  })

  it("不误吞后续旗标位（同名旗标取首个）", () => {
    expect(readPromptPrefix(["--prompt-prefix", "A", "--prompt-prefix", "B"])).toBe("A")
  })
})

describe("applyPromptPrefix（首条 user 消息装配层）", () => {
  const prompt = "# Your deck (share code AAA)\n\n## Characters\n- 重云\n\nWrite a GamePlanV1."

  it("带前缀时首 user 消息以「前缀 + \\n」开头", () => {
    const out = applyPromptPrefix(prompt, "鲸鱼娘妈妈！")
    expect(out.startsWith("鲸鱼娘妈妈！\n")).toBe(true)
    // 首三行：第 1 行 = 注入文本，第 2 行起 = 原提示词原文
    expect(out.split("\n").slice(0, 3)).toEqual(["鲸鱼娘妈妈！", "# Your deck (share code AAA)", ""])
  })

  it("原文在拼接后逐字节不变（仅前置 前缀+\\n）", () => {
    const out = applyPromptPrefix(prompt, "鲸鱼娘妈妈！")
    expect(out).toBe(`鲸鱼娘妈妈！\n${prompt}`)
    expect(out.slice("鲸鱼娘妈妈！\n".length)).toBe(prompt)
    expect(out.length).toBe(prompt.length + "鲸鱼娘妈妈！\n".length)
  })

  it("缺省/空前缀 → 逐字节恒等（对照臂不受影响）", () => {
    expect(applyPromptPrefix(prompt, undefined)).toBe(prompt)
    expect(applyPromptPrefix(prompt, "")).toBe(prompt)
  })

  it("注入只落在开头一处（原文内部不出现重复注入）", () => {
    const once = applyPromptPrefix(prompt, "PREFIX")
    const twice = applyPromptPrefix(once, undefined)
    expect(twice).toBe(once)
    expect(once.split("PREFIX").length - 1).toBe(1)
  })
})
