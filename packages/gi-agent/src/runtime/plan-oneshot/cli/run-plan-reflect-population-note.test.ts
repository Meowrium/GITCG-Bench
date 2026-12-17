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
 * `--population-mutation-note` 在 **生产入口 `run-plan-reflect.ts`** 里的接线 + 启动判据。
 *
 * 为什么一半是源码级：`run-plan-reflect.ts` 顶层 `await main()`，一 import 就会执行 CLI
 * （parseArgs 直接 process.exit），parseArgs 与 main() 内的装配点**无法**被单测 import。
 * 本仓库的既有先例是 `run-plan-reflect-wiring.test.ts`（以及 `agent-loop.test.ts` 的 D1）。
 * 行为侧能单测的都外移到了 `cli/reflect-population-note.ts`（见同目录
 * `reflect-population-note.test.ts`）；本文件只钉两件事：
 *
 * 1. **零件确实接在生产文件的哪些位置**（旗标全集 / 启动判据 / 提示词段 / final 采纳闸 /
 *    两条落盘路径的 `wx` 收尾），并钉住「本旗标必须在 `--patch 需要 --turns ≥ 2` 之前处理」
 *    —— 演员传来的 argv 不带 `--turns`，顺序一错 mutation 就在启动处直接死；
 * 2. **真 CLI 的启动判据**（直接起子进程，零 LLM、零网络）：非 V3 拒绝 / 目标已存在拒绝 /
 *    缺参数拒绝 / 显式 `--turns 1` 仍按既有 `--patch` 判据拦截 / 缺省轮次能被抬到可跑。
 */

import { execFile } from "node:child_process"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = readFileSync(join(HERE, "run-plan-reflect.ts"), "utf-8")
const PKG = fileURLToPath(new URL("../../../../", import.meta.url))

// ── ① 源码级接线 ──────────────────────────────────────────────────────────

describe("接线：旗标面（认识 + 只给 V3 mutation 面 + 缺省轮次）", () => {
  it("旗标进了 KNOWN_REFLECT_FLAGS（否则 fail-fast 会把它当 typo 拒掉）", () => {
    const setStart = SRC.indexOf("const KNOWN_REFLECT_FLAGS")
    const declared = SRC.indexOf('"--population-mutation-note"')
    expect(setStart).toBeGreaterThan(-1)
    expect(declared).toBeGreaterThan(setStart)
    // 必须在集合的收尾 `])` 之前
    const setEnd = SRC.indexOf("])", setStart)
    expect(declared).toBeLessThan(setEnd)
  })

  it("解析块：要求 --evolution-v3 + --patch，并走两个反射专用 helper", () => {
    const block = SRC.indexOf('if (args.includes("--population-mutation-note"))')
    expect(block).toBeGreaterThan(-1)
    expect(SRC).toMatch(/只在 V3 mutation 面开放/)
    expect(SRC).toContain("parsePopulationMutationNotePath(get(\"population-mutation-note\"))")
    expect(SRC).toContain("assertPopulationMutationNoteAbsent(populationMutationNote)")
    // 只赋值给 args.populationMutationNote（不给其它臂塞默认值）
    expect(SRC).toContain("populationMutationNote,")
  })

  it("缺省轮次：只在**没给** --turns 时抬到 V3_MUTATION_DEFAULT_TURNS", () => {
    const line = 'if (!args.includes("--turns")) turns = Math.max(turns, V3_MUTATION_DEFAULT_TURNS)'
    expect(SRC).toContain(line)
  })

  it("顺序：本旗标的处理必须在 `--patch 需要 --turns ≥ 2` 之前（否则演员的 argv 一启动就死）", () => {
    const ours = SRC.indexOf('if (args.includes("--population-mutation-note"))')
    const patchTurnsGate = SRC.indexOf("需要 --turns ≥ 2")
    expect(ours).toBeGreaterThan(-1)
    expect(patchTurnsGate).toBeGreaterThan(-1)
    expect(ours).toBeLessThan(patchTurnsGate)
  })

  it("不碰证据校验：V3 输入隔离与 reflect 输入检查仍在（本旗标不是旁路）", () => {
    expect(SRC).toContain("v3FlagErrors({")
    expect(SRC).toContain("checkReflectV4Inputs(")
    expect(SRC).toContain("--evolution-v3 输入隔离校验失败")
  })
})

describe("接线：提示词面（只在旗标在场时拼，且落在系统提示词里）", () => {
  it("系统提示词 = compose(buildSystem, 旁档)：装配本身按数据钉，入口只钉调用点", () => {
    // 两个分支的逐字节行为由 reflect-population-note.test.ts 用真实数据钉住
    // （缺省 === buildSystem；在场 === buildSystem + "\n\n" + 自述段）。
    // 这里只钉生产入口**确实调用那个 helper**，且把同一个拼好的值喂下去。
    expect(SRC).toContain("composePopulationMutationSystem(buildSystem, args.populationMutationNote)")
    // 送进 harness 的 system 必须由 reflectSystem 派生（Tool 臂只在其后再追加沙盒段）
    expect(SRC).toMatch(/system: [^\n]*reflectSystem/)
    // prompt 落盘也必须落拼好的那份（泄漏审计看得到模型真读到的字节）
    expect(SRC).toContain("`# SYSTEM\\n\\n${reflectSystem}\\n\\n# USER（首轮）")
  })
})

describe("接线：final 采纳闸 + 落盘（wx 只在成功 final）", () => {
  it("采纳闸包在 check 最外层，并把命令顶层 thoughtSummary 透传给内层", () => {
    expect(SRC).toContain("check: withPopulationMutationNoteOf(withScopedVerdictDebtOf(")
    expect(SRC).toContain("const checked = await inner(action, payload, pos, thoughtSummary)")
    expect(SRC).toContain("if (args.populationMutationNote === undefined) return checked")
    expect(SRC).toContain("extractPopulationMutationNote(payload, thoughtSummary)")
    // 只认被采纳的 final：draft 不校验、不记
    expect(SRC).toContain('if (!checked.ok || action !== "final") return checked')
  })

  it("两条落盘路径（portfolio / 单树）都在 afterWrite 收尾里写旁档", () => {
    // 定义一次（`const writePopulationNoteForLanded = async`）+ 调用两次（两处 afterWrite）
    expect(SRC).toContain("const writePopulationNoteForLanded = async (landedPlan: GamePlanV1)")
    const calls = SRC.split("await writePopulationNoteForLanded(").length - 1
    expect(calls).toBe(2)
    expect(SRC).toContain("await writePopulationNoteForLanded(landedGeneral)")
    expect(SRC).toContain("writePopulationNoteForLanded(finalResult!.revised)")
    // portfolio 侧 general 层取不到时不许 `!` 硬断（写完正式产物再抛栈 = 半成品）
    expect(SRC).toContain("landedWorkingPortfolio?.general ?? finalResult?.workingPortfolio?.general")
  })

  it("写盘条件：terminatedBy === \"final\" + 自述已采纳 + 走 wx 实现", () => {
    expect(SRC).toContain('if (outcome.stats.terminatedBy !== "final") return')
    expect(SRC).toContain("if (acceptedPopulationNote === null)")
    expect(SRC).toContain("await writePopulationMutationNote({")
    // 写失败必须让进程非零退出（少一份旁档 = 下游不可采纳，不能静默成功）
    expect(SRC).toContain("if (populationNoteWriteFailed)")
    expect(SRC).toContain("process.exitCode = 1")
  })
})

// ── ② 真 CLI 的启动判据（子进程；零 LLM、零网络）────────────────────────────

const execFileAsync = promisify(execFile)

interface CliRun {
  readonly code: number
  readonly output: string
}

/**
 * 起一次真 CLI。
 *
 * `env` 刻意收窄（只留 PATH 一类系统变量 + 一个不可达的 OPENAI 端点）：本文件的用例都在
 * **任何模型派发之前**就结束，收窄 env 是为了万一判据回退也不会碰到真端点。
 */
async function runCli(args: readonly string[], timeoutMs = 120_000): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => (
      /^(PATH|SYSTEMROOT|TEMP|TMP|PATHEXT|COMSPEC|LOCALAPPDATA|APPDATA)$/i.test(key)
    ))),
    OPENAI_BASE_URL: "https://mutation-note-test.invalid",
    OPENAI_API_KEY: "fake-not-a-key",
    OPENAI_MODEL: "local-mutation-note-stub",
  }
  const cli = join(PKG, "src/runtime/plan-oneshot/cli/run-plan-reflect.ts")
  try {
    const result = await execFileAsync(process.execPath, [join(PKG, "../config/bin/gnx.mjs"), cli, ...args], {
      cwd: PKG,
      encoding: "utf8",
      timeout: timeoutMs,
      env,
    })
    return { code: 0, output: `${result.stdout}\n${result.stderr}` }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; killed?: boolean }
    if (failure.killed || typeof failure.code !== "number") throw error
    return { code: failure.code, output: `${failure.stdout ?? ""}\n${failure.stderr ?? ""}` }
  }
}

/** 一套「光看参数面就合法」的 V3 mutation argv（路径全指向不存在的临时位置） */
async function mutationArgs(overrides: { readonly notePath?: string; readonly v3?: boolean; readonly turns?: string; readonly extra?: readonly string[] } = {}): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "reflect-mutation-note-cli-"))
  const notePath = overrides.notePath ?? join(root, "out", "population.mutation.json")
  const v3 = overrides.v3 ?? true
  return [
    "--run-dir", join(root, "run"),
    "--side", "0",
    "--round", "0",
    "--out", join(root, "out"),
    "--portfolio", join(root, "portfolio.json"),
    "--patch",
    "--evidence", "engine-only",
    "--sequence-fields", "on",
    "--option-sequences", "off",
    ...(v3 ? ["--evolution-v3", "--seed-pools", join(root, "seed-pools.json"), "--metric-set", join(root, "metrics.json"), "--metric-ids", "hp_adv_r1"] : []),
    ...(overrides.turns !== undefined ? ["--turns", overrides.turns] : []),
    "--model", "local-mutation-note-stub",
    "--population-mutation-note", notePath,
    ...(overrides.extra ?? []),
  ]
}

describe("真 CLI 启动判据：--population-mutation-note", () => {
  it("非 V3 臂传它 ⇒ 启动即拒（点名旗标，不静默 no-op）", async () => {
    const run = await runCli(await mutationArgs({ v3: false }))
    expect(run.code).toBe(1)
    expect(run.output).toContain("只在 V3 mutation 面开放")
  }, 180_000)

  it("缺路径参数（把下一条旗标当值）⇒ 启动即拒", async () => {
    const root = await mkdtemp(join(tmpdir(), "reflect-mutation-note-cli-"))
    const args = [
      "--run-dir", join(root, "run"), "--side", "0", "--round", "0",
      "--out", join(root, "out"), "--portfolio", join(root, "portfolio.json"),
      "--patch", "--evidence", "engine-only", "--sequence-fields", "on", "--option-sequences", "off",
      "--evolution-v3", "--seed-pools", join(root, "seed-pools.json"),
      "--metric-set", join(root, "metrics.json"), "--metric-ids", "hp_adv_r1",
      "--population-mutation-note",
    ]
    const run = await runCli(args)
    expect(run.code).toBe(1)
    expect(run.output).toContain("需要文件路径参数")
  }, 180_000)

  it("目标旁档已存在 ⇒ 启动即拒（不复用旧产物）", async () => {
    const root = await mkdtemp(join(tmpdir(), "reflect-mutation-note-cli-"))
    const notePath = join(root, "population.mutation.json")
    await writeFile(notePath, "{\"summary\":\"stale\"}\n", "utf-8")
    const run = await runCli(await mutationArgs({ notePath }))
    expect(run.code).toBe(1)
    expect(run.output).toContain("目标已存在")
  }, 180_000)

  it("缺省 --turns 时被抬到可跑（不再撞 --patch 的轮次下限），并继续走到计划装载", async () => {
    const run = await runCli(await mutationArgs())
    // 关键：不再出现「--patch 需要 --turns ≥ 2」；错误必须来自更后面的阶段（计划装载）
    expect(run.output).not.toContain("需要 --turns ≥ 2")
    expect(run.output).toContain("找不到计划文件")
  }, 180_000)

  it("显式 --turns 1 ⇒ 仍按既有 --patch 判据拦截（缺省值不覆盖显式预算）", async () => {
    const run = await runCli(await mutationArgs({ turns: "1" }))
    expect(run.code).toBe(1)
    expect(run.output).toContain("需要 --turns ≥ 2")
  }, 180_000)
})
