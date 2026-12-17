// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it, vi } from "vitest"
import {
  parseCostAuthorization,
  v3RunProviders,
} from "../../src/runtime/plan-oneshot/cli/run-plan-evolve-v3.js"
import { bindDeepSeekCredentialsFromDotEnv, parseRunAblationArgs } from "./run-v3-strategy-ablation.js"
import { ABLATION_COST_POLICY } from "./v3-strategy-ablation-inputs.js"

describe("bindDeepSeekCredentialsFromDotEnv", () => {
  it("从 .env 注入 DEEPSEEK_URL 与 DEEPSEEK_API_KEY 到 OPENAI_* 并通过 v3RunProviders 校验", () => {
    const env: NodeJS.ProcessEnv = {}
    const loadDotEnv = vi.fn(() => {
      env.DEEPSEEK_URL = "https://api.deepseek.com"
      env.DEEPSEEK_API_KEY = "sk-fake-deepseek-test-key"
    })

    bindDeepSeekCredentialsFromDotEnv(env, loadDotEnv)

    expect(loadDotEnv).toHaveBeenCalledTimes(1)
    expect(env.OPENAI_BASE_URL).toBe("https://api.deepseek.com")
    expect(env.OPENAI_API_KEY).toBe("sk-fake-deepseek-test-key")

    const cash = parseCostAuthorization(ABLATION_COST_POLICY, ["deepseek-flash"])
    expect(() => v3RunProviders({ author: { model: "deepseek-flash" } }, env, cash)).not.toThrow()
  })

  it("外层已显式设置 OPENAI_BASE_URL 与 OPENAI_API_KEY 时不调用 loadDotEnv 且保留外层值", () => {
    const env: NodeJS.ProcessEnv = {
      OPENAI_BASE_URL: "https://api.deepseek.com",
      OPENAI_API_KEY: "sk-explicit-outer",
    }
    const loadDotEnv = vi.fn(() => {
      env.DEEPSEEK_URL = "https://other.example.com"
      env.DEEPSEEK_API_KEY = "sk-other-dotenv"
    })

    bindDeepSeekCredentialsFromDotEnv(env, loadDotEnv)

    expect(loadDotEnv).not.toHaveBeenCalled()
    expect(env.OPENAI_BASE_URL).toBe("https://api.deepseek.com")
    expect(env.OPENAI_API_KEY).toBe("sk-explicit-outer")
  })

  it("仅预设其一时仅补齐缺失的一侧", () => {
    const env: NodeJS.ProcessEnv = {
      OPENAI_BASE_URL: "https://api.deepseek.com",
    }
    const loadDotEnv = vi.fn(() => {
      env.DEEPSEEK_URL = "https://ignored.example.com"
      env.DEEPSEEK_API_KEY = "sk-filled-from-dotenv"
    })

    bindDeepSeekCredentialsFromDotEnv(env, loadDotEnv)

    expect(loadDotEnv).toHaveBeenCalledTimes(1)
    expect(env.OPENAI_BASE_URL).toBe("https://api.deepseek.com")
    expect(env.OPENAI_API_KEY).toBe("sk-filled-from-dotenv")
  })
})

describe("parseRunAblationArgs", () => {
  it("允许 --execute --resume，拒绝 --dry-run --resume 或无 --execute 的 --resume", () => {
    const ok = parseRunAblationArgs(["--bundle", "output/b", "--execute", "--resume", "--deck", "leilang"])
    expect(ok.execute).toBe(true)
    expect(ok.resume).toBe(true)
    expect(ok.deck).toBe("leilang")
    expect(() => parseRunAblationArgs(["--bundle", "output/b", "--resume"])).toThrow(/usage:/)
    expect(() => parseRunAblationArgs(["--bundle", "output/b", "--dry-run", "--resume"])).toThrow(/usage:/)
  })

  it("支持 --trace-signatures full|lean 并拒绝非法或重复取值", () => {
    expect(parseRunAblationArgs(["--bundle", "output/b", "--trace-signatures", "lean"]).traceSignatures).toBe("lean")
    expect(parseRunAblationArgs(["--bundle", "output/b", "--trace-signatures", "full"]).traceSignatures).toBe("full")
    expect(() => parseRunAblationArgs(["--bundle", "output/b", "--trace-signatures", "compact"])).toThrow(/usage:/)
    expect(() => parseRunAblationArgs(["--bundle", "output/b", "--trace-signatures", "lean", "--trace-signatures", "full"])).toThrow(/usage:/)
  })
})
