// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L3 链层 CLI 的**纯函数**单测（旗标严模式 / 版本闸 / 选局选链 / 决策点定位 / 身份推导）
 * + 三条**子进程**端到端断言（版本不符 exit 1、旗标错误 exit 1、`--dry-run` 零 rollout 落产物）。
 *
 * 子进程用例需要 `output/attribution-testdata/_w32-unlock` fixture；缺失 ⇒ 跳过
 * （与 `event-attribution.test.ts` 的 fixture 纪律同源）。
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import {
  ANCHOR_ASSERTIONS_VERSION,
  assertAssertionsVersion,
  identityOfStep,
  locateNecessityDecisionPoint,
  parseChainCliArgs,
  selectGameAndChain,
  type GameChainScan,
} from "./run-chain-attribution.js"
import type { ChainAnchorSearchResult, ChainDeclarationInput } from "../chain-attribution.js"

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")
const CLI_REL = "src/learning/attribution/cli/run-chain-attribution.ts"
const FIXTURE_DIR = resolve(PKG_DIR, "../../output/attribution-testdata/_w32-unlock")
const FIXTURE_RUN = join(FIXTURE_DIR, "run")
const FIXTURE_ASSERTIONS = join(FIXTURE_DIR, "plan.json.anchor-assertions.json")
const hasFixture = existsSync(FIXTURE_RUN) && existsSync(FIXTURE_ASSERTIONS)
// W3.4-c 案②：W3.3.5 的 LLM 旁档（3 条 comboLine：#0/#1 = 2/3 谓词、#2 = 0/3 全缺）
const FIXTURE_W35_DIR = resolve(PKG_DIR, "../../output/attribution-testdata/_w35-llm")
const FIXTURE_W35_RUN = join(FIXTURE_W35_DIR, "run")
const FIXTURE_W35_ASSERTIONS = join(FIXTURE_W35_DIR, "plan.json.anchor-assertions.json")
const hasW35Fixture = existsSync(FIXTURE_W35_RUN) && existsSync(FIXTURE_W35_ASSERTIONS)

function runCli(args: string[], timeoutMs: number): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(`pnpm exec gnx ${CLI_REL} ${args.join(" ")}`, {
    cwd: PKG_DIR,
    shell: true,
    encoding: "utf-8",
    timeout: timeoutMs,
  })
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 旗标（strict parseArgs）
// ─────────────────────────────────────────────────────────────────────────────

describe("parseChainCliArgs（严模式）", () => {
  it("必填旗标缺失 ⇒ 抛错", () => {
    expect(() => parseChainCliArgs([])).toThrow(/--assertions/)
    expect(() => parseChainCliArgs(["--assertions", "a.json"])).toThrow(/--run-dir/)
  })

  it("未知旗标 ⇒ 抛错（不静默忽略）", () => {
    expect(() => parseChainCliArgs(["--assertions", "a.json", "--run-dir", "r", "--nope"])).toThrow()
  })

  it("位置参数 ⇒ 抛错", () => {
    expect(() => parseChainCliArgs(["--assertions", "a.json", "--run-dir", "r", "extra"])).toThrow()
  })

  it("数值域校验（--rollouts / --sub-rollouts / --batch-size / --pi-ci-tol / --bootstrap-iterations）", () => {
    const base = ["--assertions", "a.json", "--run-dir", "r"]
    expect(() => parseChainCliArgs([...base, "--rollouts", "1"])).toThrow(/rollouts/)
    expect(() => parseChainCliArgs([...base, "--sub-rollouts", "0"])).toThrow(/sub-rollouts/)
    expect(() => parseChainCliArgs([...base, "--batch-size", "0"])).toThrow(/batch-size/)
    expect(() => parseChainCliArgs([...base, "--bootstrap-iterations", "0"])).toThrow(/bootstrap-iterations/)
    expect(() => parseChainCliArgs([...base, "--pi-ci-tol", "abc"])).toThrow(/pi-ci-tol/)
    expect(() => parseChainCliArgs([...base, "--horizon-rounds", "0"])).toThrow(/horizon-rounds/)
    expect(() => parseChainCliArgs([...base, "--max-games", "-1"])).toThrow(/max-games/)
  })

  it("缺省值符合提案（K=64 / K′=32 / seed chain-v1 / batch 16 / horizon 2 / tol 0.25）", () => {
    const cli = parseChainCliArgs(["--assertions", "a.json", "--run-dir", "r"])
    expect(cli).toMatchObject({
      rollouts: 64,
      subRollouts: 32,
      seedSet: "chain-v1",
      batchSize: 16,
      horizonRounds: 2,
      piCiTol: 0.25,
      maxGames: 0,
      budgetRollouts: 0,
      timeoutMs: 60_000,
      bootstrapIterations: 1000,
      subThreshold: null,
      gameVersion: "",
      dryRun: false,
      quiet: false,
      game: "",
      chains: "",
    })
  })

  it("路径解析为绝对路径；--chains / --out 可留空", () => {
    const cli = parseChainCliArgs(["--assertions", "a.json", "--run-dir", "r", "--chains", "c.json", "--out", "o"])
    expect(cli.assertions).toBe(resolve("a.json"))
    expect(cli.runDir).toBe(resolve("r"))
    expect(cli.chains).toBe(resolve("c.json"))
    expect(cli.out).toBe("o")
  })

  it("--sub-threshold：空串 = null（缺省 τ_sub），数值可解析", () => {
    const base = ["--assertions", "a.json", "--run-dir", "r"]
    expect(parseChainCliArgs(base).subThreshold).toBeNull()
    expect(parseChainCliArgs([...base, "--sub-threshold", "0.375"]).subThreshold).toBeCloseTo(0.375, 12)
    expect(() => parseChainCliArgs([...base, "--sub-threshold", "x"])).toThrow(/sub-threshold/)
  })

  it("--dry-run / --quiet 为布尔开关", () => {
    const cli = parseChainCliArgs(["--assertions", "a.json", "--run-dir", "r", "--dry-run", "--quiet"])
    expect(cli.dryRun).toBe(true)
    expect(cli.quiet).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. 版本闸
// ─────────────────────────────────────────────────────────────────────────────

describe("assertAssertionsVersion（硬闸）", () => {
  it("版本相符 ⇒ 返回 comboLines（缺失时给空数组）", () => {
    expect(assertAssertionsVersion({ version: ANCHOR_ASSERTIONS_VERSION, comboLines: [1] }).comboLines).toEqual([1])
    expect(assertAssertionsVersion({ version: ANCHOR_ASSERTIONS_VERSION }).comboLines).toEqual([])
  })

  it("版本不符 / 缺失 ⇒ 抛错（消息带实际版本）", () => {
    expect(() => assertAssertionsVersion({ version: "AnchorAssertionsV2" })).toThrow(/AnchorAssertionsV2/)
    expect(() => assertAssertionsVersion({})).toThrow(/null/)
    expect(() => assertAssertionsVersion(null)).toThrow(/null/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. 身份 / 决策点定位（纯函数）
// ─────────────────────────────────────────────────────────────────────────────

describe("identityOfStep / locateNecessityDecisionPoint", () => {
  it("身份推导：skill 优先 → useSkill#；只有 card → playCard#；都没有 → null（不猜）", () => {
    expect(identityOfStep({ step_index: 0, action: "useSkill", skill_def_id: 14032, card_def_id: null })).toBe("useSkill#14032")
    expect(identityOfStep({ step_index: 0, action: "playCard", skill_def_id: null, card_def_id: 333011 })).toBe("playCard#333011")
    expect(identityOfStep({ step_index: 0, action: "switchActive", skill_def_id: null, card_def_id: null })).toBeNull()
  })

  it("定位 = searchStart 之后第一个本侧且 c_i ∈ 候选的决策点（严格 after、跳过不含目标的点）", () => {
    const decisions = [
      { entry_index: 5, round: 1, actor: 0 as const },
      { entry_index: 9, round: 1, actor: 0 as const },
      { entry_index: 12, round: 1, actor: 1 as const },
      { entry_index: 20, round: 2, actor: 0 as const },
    ]
    const table: Record<number, Array<string | null>> = {
      5: ["playCard#1"],
      9: ["playCard#333011", "useSkill#14032"],
      12: ["playCard#333011"],
      20: ["playCard#333011"],
    }
    const res = locateNecessityDecisionPoint({
      decisions,
      side: 0,
      searchStart: 5,
      targetIdentity: "playCard#333011",
      identitiesAt: (i) => table[i] ?? [],
    })
    expect(res.decision).toMatchObject({ entry_index: 9, round: 1 })
    expect(res.decision!.candidates).toEqual(["playCard#333011", "useSkill#14032"])
    expect(res.naReason).toBeNull()
  })

  it("目标不在任何候选 ⇒ step_not_in_candidates（不后退、不猜）", () => {
    const res = locateNecessityDecisionPoint({
      decisions: [{ entry_index: 9, round: 1, actor: 0 }],
      side: 0,
      searchStart: 5,
      targetIdentity: "useSkill#9999",
      identitiesAt: () => ["useSkill#14032"],
    })
    expect(res.decision).toBeNull()
    expect(res.naReason).toBe("step_not_in_candidates")
  })

  it("目标身份不可解析（null）⇒ ambiguous（不猜）", () => {
    const res = locateNecessityDecisionPoint({
      decisions: [{ entry_index: 9, round: 1, actor: 0 }],
      side: 0,
      searchStart: 0,
      targetIdentity: null,
      identitiesAt: () => ["useSkill#14032"],
    })
    expect(res.naReason).toBe("ambiguous")
  })

  it("inclusive=true：searchStart 本身算候选点（链首步的必要性落点常数就是 s₀）", () => {
    const decisions = [
      { entry_index: 5, round: 1, actor: 0 as const },
      { entry_index: 9, round: 1, actor: 0 as const },
    ]
    const table: Record<number, Array<string | null>> = {
      5: ["playCard#333011"],
      9: ["playCard#333011"],
    }
    const exclusive = locateNecessityDecisionPoint({
      decisions,
      side: 0,
      searchStart: 5,
      targetIdentity: "playCard#333011",
      identitiesAt: (i) => table[i] ?? [],
    })
    expect(exclusive.decision!.entry_index).toBe(9)
    const inclusive = locateNecessityDecisionPoint({
      decisions,
      side: 0,
      searchStart: 5,
      inclusive: true,
      targetIdentity: "playCard#333011",
      identitiesAt: (i) => table[i] ?? [],
    })
    expect(inclusive.decision!.entry_index).toBe(5)
  })

  it("只认本侧（对手决策点不算）", () => {
    const res = locateNecessityDecisionPoint({
      decisions: [
        { entry_index: 7, round: 1, actor: 1 },
        { entry_index: 9, round: 1, actor: 0 },
      ],
      side: 0,
      searchStart: 0,
      targetIdentity: "useSkill#14032",
      identitiesAt: () => ["useSkill#14032"],
    })
    expect(res.decision!.entry_index).toBe(9)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. 选局 / 选链策略
// ─────────────────────────────────────────────────────────────────────────────

function chainOf(id: string, steps: number): ChainDeclarationInput {
  return {
    chain_id: id,
    label: id,
    declared_by: "manual",
    declared_by_source: "manual",
    completionWindow: 2,
    steps: Array.from({ length: steps }, (_, i) => ({
      step_index: i,
      action: "useSkill",
      card_def_id: null,
      skill_def_id: 1000 + i,
      milestone: { when: [{ field: "round", op: ">=", value: i + 1 }] as never },
    })),
  }
}

function anchorResult(prefix: number, steps: number): ChainAnchorSearchResult {
  return {
    anchors: Array.from({ length: steps }, (_, i) => ({
      step_index: i,
      entry_index: i < prefix ? i : null,
      resume_entry_index: i < prefix ? i : null,
      round: i < prefix ? 1 : null,
      phase: i < prefix ? "action" : null,
      resume_delta_entries: i < prefix ? 0 : null,
      anchored: i < prefix,
      na_reason: i < prefix ? null : "anchor_unreached",
    })),
    start_entry_index: prefix > 0 ? 0 : null,
    anchored_prefix: prefix,
    matched_steps: prefix,
    warnings: [],
  }
}

function scan(game: string, perChain: Record<string, number>, steps = 3): GameChainScan {
  return {
    game_dir: game,
    side: 0,
    seed: 10000,
    entries: 100,
    perChain: new Map(Object.entries(perChain).map(([id, prefix]) => [id, anchorResult(prefix, steps)])),
  }
}

describe("selectGameAndChain（最长锚定前缀局）", () => {
  const chains = [chainOf("c1", 3), chainOf("c2", 3)]

  it("锚定前缀最长者胜", () => {
    const selection = selectGameAndChain([scan("game-0001", { c1: 2, c2: 1 }), scan("game-0002", { c1: 3, c2: 0 })], chains)!
    expect(selection.game.game_dir).toBe("game-0002")
    expect(selection.chain.chain_id).toBe("c1")
    expect(selection.anchoredPrefix).toBe(3)
  })

  it("前缀平手 ⇒ 锚到步数多者（跨链比较）", () => {
    const a = scan("game-0001", { c1: 2 })
    const b = scan("game-0002", { c1: 2 })
    // 让 game-0002 的链锚到步数更多（前缀同为 2 时）
    b.perChain.set("c1", { ...anchorResult(2, 3), matched_steps: 3 })
    const selection = selectGameAndChain([a, b], [chains[0]!])!
    expect(selection.game.game_dir).toBe("game-0002")
  })

  it("前缀与锚到步数都平手 ⇒ 局名升序", () => {
    const selection = selectGameAndChain([scan("game-0009", { c1: 2 }), scan("game-0003", { c1: 2 })], [chains[0]!])!
    expect(selection.game.game_dir).toBe("game-0003")
  })

  it("同局多链平手 ⇒ 声明序（确定性）", () => {
    const selection = selectGameAndChain([scan("game-0001", { c1: 2, c2: 2 })], chains)!
    expect(selection.chain.chain_id).toBe("c1")
  })

  it("无候选 ⇒ null", () => {
    expect(selectGameAndChain([], chains)).toBeNull()
    expect(selectGameAndChain([scan("game-0001", {})], chains)).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. 子进程端到端（版本闸 / 旗标 / dry-run）
// ─────────────────────────────────────────────────────────────────────────────

describe("CLI 子进程（exit code 与产物）", () => {
  it("旗标错误 ⇒ exit 1", () => {
    const res = runCli(["--assertions", "a.json", "--run-dir", "r", "--nope"], 180_000)
    expect(res.status).toBe(1)
    expect(`${res.stdout}${res.stderr}`).toContain("nope")
  }, 200_000)

  it("版本不符 ⇒ exit 1（读到产物的 version 就停，不碰 run 目录）", () => {
    const dir = mkdtempSync(join(tmpdir(), "chain-attr-gate-"))
    const assertions = join(dir, "bogus.json")
    writeFileSync(assertions, JSON.stringify({ version: "NotAnchorAssertionsV1", comboLines: [] }), "utf-8")
    const res = runCli(["--assertions", assertions, "--run-dir", dir, "--dry-run"], 180_000)
    expect(res.status).toBe(1)
    expect(`${res.stdout}${res.stderr}`).toContain("AnchorAssertionsV1")
  }, 200_000)

  it.skipIf(!hasFixture)("--dry-run ⇒ 声明装载 + 锚点查找落合法产物（零 rollout）", () => {
    const dir = mkdtempSync(join(tmpdir(), "chain-attr-dry-"))
    const chainsPath = join(dir, "chains.manual.json")
    writeFileSync(
      chainsPath,
      JSON.stringify({
        chains: [
          {
            chain_id: "tmp-dry-run",
            label: "dry-run 链",
            steps: [
              {
                step_index: 0,
                action: "playCard",
                card_def_id: 333011,
                skill_def_id: null,
                milestone: { when: [{ field: "round", op: ">=", value: 2 }] },
              },
              {
                step_index: 1,
                action: "useSkill",
                card_def_id: null,
                skill_def_id: 14032,
                milestone: { when: [{ field: "round", op: ">=", value: 3 }] },
              },
            ],
          },
        ],
      }),
      "utf-8",
    )
    const res = runCli(
      [
        "--assertions",
        FIXTURE_ASSERTIONS,
        "--run-dir",
        FIXTURE_RUN,
        "--chains",
        chainsPath,
        "--out",
        dir,
        "--game",
        "game-0001",
        "--dry-run",
        "--quiet",
      ],
      180_000,
    )
    expect(res.status).toBe(0)
    const report = JSON.parse(readFileSync(join(dir, "chain-attribution.json"), "utf-8")) as Record<string, unknown>
    expect(report.schema_version).toBe("chain_attr.v1")
    expect(report.chain_id).toBe("tmp-dry-run")
    expect(report.declared_by).toBe("manual")
    expect(report.dry_run).toBe(true)
    expect((report.epoch as { rollouts: number }).rollouts).toBe(0)
    expect((report.steps as unknown[]).length).toBe(2)
    // 契约键逐字段在位 + 增量键在位
    for (const key of ["chain_id", "declared_by", "steps", "log_p_chain", "v_payoff", "bottleneck_step"]) {
      expect(report).toHaveProperty(key)
    }
    for (const key of [
      "declaration_mix",
      "anchors",
      "na_reasons",
      "ref_pick_rate",
      "consistency_check",
      "epoch",
      "guardrails",
      "warnings",
    ]) {
      expect(report).toHaveProperty(key)
    }
    const step = (report.steps as Array<Record<string, unknown>>)[0]!
    expect(Object.keys(step).sort()).toEqual([
      "irreplaceability",
      "milestone_segment",
      "necessity",
      "pi_i",
      "pi_i_ci95",
      "step_index",
      "substitutes",
    ])
    expect((report.guardrails as { discipline: string }).discipline).toContain("强度证据")
    const md = readFileSync(join(dir, "chain-attribution.md"), "utf-8")
    expect(md).toContain("| step | π_i (95% CI) | necessity | irreplaceability | Δlog P 贡献 | 里程碑段归属 |")
    expect(md).toContain("dry-run（未跑任何 rollout）")
  }, 200_000)

  // ── W3.4-c 案②：装载门 per-step 宽容 + provenance 透传（端到端）─────────────

  it.skipIf(!hasW35Fixture)(
    "W3.3.5 LLM 旁档 dry-run：部分谓词链 #0/#1 装载、全缺链 #2 仍 skip（旧口径下 3/3 被否决）",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "chain-attr-w35-"))
      const res = runCli(
        [
          "--assertions",
          FIXTURE_W35_ASSERTIONS,
          "--run-dir",
          FIXTURE_W35_RUN,
          "--out",
          dir,
          "--dry-run",
          "--quiet",
        ],
        180_000,
      )
      expect(res.status).toBe(0)
      const report = JSON.parse(readFileSync(join(dir, "chain-attribution.json"), "utf-8")) as Record<string, unknown>
      const mix = report.declaration_mix as Record<string, number>
      expect(mix.combo_line_chains).toBe(2)
      expect(mix.combo_line_steps).toBe(6)
      expect(mix.skipped).toBe(1)
      expect(mix.chains_with_partial_milestones).toBe(2)
      // 每条装载链各 1 步缺谓词：#0 末步（step 2）、#1 中间步（step 1）
      const skippedSteps = report.skipped_steps as Array<Record<string, unknown>>
      expect(skippedSteps).toHaveLength(2)
      expect(skippedSteps.map((s) => s.step_index)).toEqual([2, 1])
      expect(skippedSteps.every((s) => s.reason === "milestone_not_declared")).toBe(true)
      // comboLine 源不写作者 ⇒ 不猜 provenance
      expect(report.declared_by_source).toBeNull()
      // 缺谓词步在 dry-run 就如实标 n/a（不把「装载成功」读成「全步锚到」）
      const diags = report.step_diagnostics as Array<{ step_index: number; na_reasons: string[] }>
      expect(diags[2]!.na_reasons).toContain("milestone_not_declared")
      expect(diags[2]!.na_reasons).toContain("anchor_unreached")
      const md = readFileSync(join(dir, "chain-attribution.md"), "utf-8")
      expect(md).toContain("装载 2 链（其中 2 条**部分谓词**）、步级跳过 2 步、整链跳过 1 条")
      expect(md).toContain("装载成功 ≠ 全步锚到")
    },
    200_000,
  )

  it.skipIf(!hasFixture)(
    "--chains 部分谓词链（2/3）dry-run：装载成功 + declared_by=llm 透传 + 步级诊断落档",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "chain-attr-partial-"))
      const chainsPath = join(dir, "chains.llm.json")
      writeFileSync(
        chainsPath,
        JSON.stringify({
          chains: [
            {
              chain_id: "w34c-llm-partial",
              label: "LLM 部分谓词链",
              declared_by: "llm",
              steps: [
                {
                  step_index: 0,
                  action: "playCard",
                  card_def_id: 333011,
                  skill_def_id: null,
                  milestone: { when: [{ field: "round", op: ">=", value: 2 }], at: "after" },
                },
                {
                  step_index: 1,
                  action: "useSkill",
                  card_def_id: null,
                  skill_def_id: 14032,
                  milestone: { when: [{ field: "round", op: ">=", value: 3 }] },
                },
                // 末步显式空占位（P-A 侧案①的形态）⇒ 按缺谓词步处理，但不牵连全链
                { step_index: 2, action: "useSkill", card_def_id: null, skill_def_id: 13062, milestone: { when: [] } },
              ],
            },
          ],
        }),
        "utf-8",
      )
      const res = runCli(
        [
          "--assertions",
          FIXTURE_ASSERTIONS,
          "--run-dir",
          FIXTURE_RUN,
          "--chains",
          chainsPath,
          "--out",
          dir,
          "--game",
          "game-0001",
          "--dry-run",
          "--quiet",
        ],
        180_000,
      )
      expect(res.status).toBe(0)
      const report = JSON.parse(readFileSync(join(dir, "chain-attribution.json"), "utf-8")) as Record<string, unknown>
      expect(report.chain_id).toBe("w34c-llm-partial")
      // 装载口 declared_by 仍是契约值（types.ts 零改动），作者身份走增量诊断键
      expect(report.declared_by).toBe("manual")
      expect(report.declared_by_source).toBe("llm")
      const mix = report.declaration_mix as Record<string, number>
      expect(mix.manual_chains).toBe(1)
      expect(mix.declared_by_llm_chains).toBe(1)
      expect(mix.declared_by_llm_steps).toBe(3)
      expect(mix.declared_by_manual_chains).toBe(0)
      expect(mix.chains_with_partial_milestones).toBe(1)
      expect(report.skipped_steps).toEqual([
        { chain_id: "w34c-llm-partial", step_index: 2, reason: "milestone_placeholder_empty" },
      ])
      expect((report.steps as unknown[]).length).toBe(3)
      const md = readFileSync(join(dir, "chain-attribution.md"), "utf-8")
      expect(md).toContain("声明来源 `manual`（作者 provenance `llm`）")
      expect(md).toContain("| 步级跳过 | w34c-llm-partial | 2 | milestone_placeholder_empty |")
    },
    200_000,
  )

  it.skipIf(!hasFixture)(
    "--chains 全缺谓词链 ⇒ 整链 skip（exit 1，不伪造产物）；declared_by 非法值同样整链 skip",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "chain-attr-allmissing-"))
      const chainsPath = join(dir, "chains.missing.json")
      writeFileSync(
        chainsPath,
        JSON.stringify({
          chains: [
            {
              chain_id: "all-missing",
              label: "全缺谓词",
              declared_by: "llm",
              steps: [
                { step_index: 0, action: "useSkill", skill_def_id: 14032 },
                { step_index: 1, action: "useSkill", skill_def_id: 13062 },
              ],
            },
            {
              chain_id: "bad-provenance",
              label: "坏 declared_by",
              declared_by: "gpt",
              steps: [{ step_index: 0, action: "useSkill", skill_def_id: 13032, milestone: { when: [{ field: "round", op: ">=", value: 1 }] } }],
            },
          ],
        }),
        "utf-8",
      )
      const res = runCli(
        [
          "--assertions",
          FIXTURE_ASSERTIONS,
          "--run-dir",
          FIXTURE_RUN,
          "--chains",
          chainsPath,
          "--out",
          dir,
          "--dry-run",
          "--quiet",
        ],
        180_000,
      )
      // comboLines 侧也无可用链（_w32-unlock 旁档的 comboLines 无 milestone）⇒ 声明侧无链、exit 1
      expect(res.status).toBe(1)
      expect(`${res.stdout}${res.stderr}`).toContain("声明侧无可用链")
    },
    200_000,
  )
})
