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

/**
 * V3 入口的**真实冷进程**回归（源码模式）。
 *
 * 背景：`NODE_ENV=development` 下，冷进程若先求值 `@gi-tcg/core` 的**包入口**、而没有
 * 先经过 `core/builder`，esbuild 的 `__name` 助手尚未就绪，进程会在 import 阶段直接
 * `TypeError: __name is not a function`。这不是"import 成功即可用"的问题，所以本测试
 * 只断言**业务分支**：
 *
 * - 缺参 ⇒ usage 分支（exit 1 + `usage:`）；
 * - `plan:evolve-v3` 给合法夹具（不带 `--execute`）⇒ 预检分支（exit 0 + `executed:false`
 *   的 JSON，回执含 authorTurns/modelBudgets）。
 *
 * 每个子进程都跑在 `--conditions=development`（源码解析）下，并通过
 * `cold-start-network-guard.mjs` **阻断一切非 loopback 网络**：任何远端 fetch 直接
 * exit 97，测试据此证明"没有偷偷联网"。
 */

import { mkdtempSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { buildV3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"

/** `packages/gi-agent`（CLI 的 cwd；`--import @gi-tcg/config/preload` 从这里解析） */
const PACKAGE_ROOT = fileURLToPath(new URL("../../../../", import.meta.url))
const GUARD = new URL("./cold-start-network-guard.mjs", import.meta.url).href
const PRELOAD = "@gi-tcg/config/preload"
/** 非本机网络被 guard 拦下时的退出码（测试据此断言"没有联网"） */
const NETWORK_BLOCKED = 97

const tmpRoots: string[] = []
afterAll(() => {
  for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface ColdRun {
  status: number | null
  stdout: string
  stderr: string
  output: string
}

/** 真冷进程：node --conditions=development + 网络 guard + 仓库 tsx preload + 真 CLI */
function spawnCold(cli: "run-plan-author" | "run-plan-reflect" | "run-plan-heldout-v3" | "run-plan-evolve-v3", argv: string[]): ColdRun {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "development",
    GI_TCG_AUTHOR_ASSETS: "repository",
    OPENAI_API_KEY: "offline-test-placeholder",
    OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
    OPENAI_MODEL: "offline-test",
  }
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "ComSpec", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const run = spawnSync(
    process.execPath,
    ["--conditions=development", "--import", GUARD, "--import", PRELOAD, fileURLToPath(new URL(`./${cli}.ts`, import.meta.url)), ...argv],
    { cwd: PACKAGE_ROOT, env, encoding: "utf8", timeout: 180_000 },
  )
  const stdout = run.stdout ?? ""
  const stderr = run.stderr ?? ""
  return { status: run.status, stdout, stderr, output: `${stdout}\n${stderr}` }
}

/** 冷启动不应出现模块求值故障、也不应被网络 guard 拦下 */
function expectNoColdStartFault(run: ColdRun): void {
  expect(run.output, run.output).not.toContain("__name is not a function")
  expect(run.status, `network guard tripped (exit ${NETWORK_BLOCKED}): ${run.output}`).not.toBe(NETWORK_BLOCKED)
}

describe("V3 入口冷进程（源码模式 + 阻断非本机网络）", () => {
  it.each(["run-plan-author", "run-plan-reflect", "run-plan-heldout-v3", "run-plan-evolve-v3"] as const)(
    "%s：缺参进入 usage 分支（不是 import 成功）",
    (cli) => {
      const run = spawnCold(cli, [])
      expectNoColdStartFault(run)
      expect(run.status, run.output).toBe(1)
      expect(run.output).toContain("usage:")
    },
  )

  it("plan:evolve-v3：给合法夹具但不带 --execute ⇒ 进入预检分支并写出生效预算", async () => {
    const outRoot = mkdtempSync(join(tmpdir(), "v3-cold-preflight-"))
    tmpRoots.push(outRoot)
    const fixture = await buildV3SmokeInputs({ outRoot, runId: "cold-preflight" })
    const run = spawnCold("run-plan-evolve-v3", ["--config", fixture.manifestPath, "--workspace-root", fixture.dir])
    expectNoColdStartFault(run)
    expect(run.status, run.output).toBe(0)
    // 预检输出是完整 JSON；只取第一段对象，避免把后续日志混进 parse
    const parsed = JSON.parse(run.stdout) as {
      executed?: boolean
      preflight?: { authorTurns?: number; modelBudgets?: Array<{ role: string; maxTokens: number }> }
    }
    expect(parsed.executed).toBe(false)
    expect(parsed.preflight?.authorTurns).toBe(9)
    expect(parsed.preflight?.modelBudgets).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "author", maxTokens: 65536 }),
    ]))
  }, 120_000)
})
