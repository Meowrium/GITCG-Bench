// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Offline r1/r3 prompt benchmark using production CLIs and a loopback responder only. */

import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawn } from "node:child_process"
import { startMockLlm, type ScriptedReply } from "../../src/runtime/plan-oneshot/evolution/v3-mock-llm.js"
import { v3FastReviseCliArgs, v3SlowReviseCliArgs } from "../../src/runtime/plan-oneshot/evolution/v3-actors.js"

const EXP = resolve("output/v3-formal-multigen-20261206-081154")
const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..")
const GNX = resolve(PACKAGE_ROOT, "..", "config", "bin", "gnx.mjs")
const MODEL = { role: "rewrite" as const, model: "deepseek-flash", maxTokens: 65536 }
const outRoot = await mkdtemp(join(tmpdir(), "v3-offline-prompt-fix-"))

function withoutStream(args: readonly string[]): string[] {
  return args.filter((arg) => arg !== "--stream")
}

async function runCli(name: "run-plan-reflect" | "run-plan-rewrite", args: readonly string[], mockUrl: string): Promise<number> {
  const cli = resolve(PACKAGE_ROOT, "src/runtime/plan-oneshot/cli", `${name}.ts`)
  const child = spawn(process.execPath, [GNX, cli, "--", ...withoutStream(args)], {
    cwd: PACKAGE_ROOT,
    env: {
      ...process.env,
      OPENAI_BASE_URL: mockUrl,
      OPENAI_API_KEY: "offline-loopback-only",
      GI_TCG_AUTHOR_ASSETS: "repository",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  child.stdout.on("data", (chunk) => { log += String(chunk) })
  child.stderr.on("data", (chunk) => { log += String(chunk) })
  const code = await new Promise<number>((resolveExit) => child.once("close", (status) => resolveExit(status ?? 1)))
  await writeFile(join(outRoot, `${name}.log`), log, "utf8")
  return code
}

function rewriteReply(targetLayer: "general" | "single:train"): ScriptedReply {
  const isGeneral = targetLayer === "general"
  return {
    content: JSON.stringify({
      action: "final",
      result: {
        version: "RewritePlanResultV1",
        targetLayer,
        architectureSummary: "把开局改为雷神先铺雷，并把收尾条件从无条件结束改成达标后早结束。",
        counterfactualDiagnosis: [
          {
            evidenceRef: "game-0001 R1",
            observedAction: "首回合动作顺序需要调整",
            counterfactualAction: "首回合直接开雷神元素战技",
            expectedMechanismShift: "雷元素附着提前",
            structuralChange: "替换开局与首条规则",
            ...(isGeneral ? { axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R1 8 骰 → 战技 3 骰 → 余 5 骰" } : {}),
          },
          {
            evidenceRef: "game-0002 R2",
            observedAction: "达到目标后仍继续行动",
            counterfactualAction: "达到目标后结束回合",
            expectedMechanismShift: "减少无效行动",
            structuralChange: "收尾规则改为条件化",
            ...(isGeneral ? { axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R2 保留后续费用" } : {}),
          },
        ],
        revisedPlan: {
          version: "GamePlanV2",
          intents: [{
            id: "setup",
            entry_priority: 1000,
            rules: [{ priority: 10, when: [{ field: "self.active.defId", op: "==", value: 1407 }], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "雷神元素战技" }],
          }],
          opening: { chooseActive: isGeneral ? [{ characterDefId: 1407, reason: "雷神首发" }] : [], mulligan: [], reroll: [] },
          phases: [],
          rules: [
            { priority: 10, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "开局雷神元素战技" },
            { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "无规则覆盖时结束回合" },
          ],
          fallback: { policy: "conservative" },
        },
      },
    }),
  }
}

async function sectionOf(text: string, heading: string, nextHeading?: string): Promise<string> {
  const start = text.indexOf(heading)
  if (start < 0) return ""
  const end = nextHeading === undefined ? text.indexOf("\n# ", start + heading.length) : text.indexOf(nextHeading, start + heading.length)
  return text.slice(start, end < 0 ? text.length : end)
}

async function measure(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8")
  const userIndex = text.indexOf("# USER")
  const digestHeading = text.includes("## Full decision-point digest") ? "## Full decision-point digest" : "## Compact decision-point digest"
  const digest = await sectionOf(text, digestHeading, "\n# Frozen metrics")
  const frozen = await sectionOf(text, "# Frozen metrics")
  return {
    path,
    totalBytes: Buffer.byteLength(text),
    systemBytes: Buffer.byteLength(text.slice(0, userIndex)),
    userBytes: Buffer.byteLength(text.slice(userIndex)),
    digestBytes: Buffer.byteLength(digest),
    frozenBytes: Buffer.byteLength(frozen),
    digestLines: digest.split(/\r?\n/).length,
    frozenLines: frozen.split(/\r?\n/).length,
  }
}

const r1Out = join(outRoot, "r1-reflect")
const r3Out = join(outRoot, "r3-rewrite")
const common = {
  seedPoolsPath: join(EXP, "seed-pools.json"),
  metricSetPath: join(EXP, "metric-set.json"),
  metricIds: ["fixed_dealt_r1", "fixed_hurt_r1", "fixed_act_hp_end_r1", "fixed_dice_left_r1", "fixed_dice_usable_r1"],
  model: MODEL,
}
const r1Args = v3FastReviseCliArgs({
  parentManifestPath: join(EXP, "out/v3-mental/author/portfolio.r0.json"),
  outDir: r1Out,
  tag: "r1",
  round: 1,
  runDirs: [join(EXP, "out/v3-mental/r1/parent/runs/train")],
  ...common,
})
const r3Args = v3SlowReviseCliArgs({
  parentManifestPath: join(EXP, "out/v3-mental/author/portfolio.r0.json"),
  outDir: r3Out,
  tag: "r3",
  round: 3,
  runDirs: [join(EXP, "out/v3-mental/r3/parent/runs/train")],
  ...common,
})

const reflectMock = await startMockLlm({ replies: [{ content: "{}" }] })
let r1Exit = 1
try {
  r1Exit = await runCli("run-plan-reflect", r1Args, reflectMock.url)
} finally {
  await reflectMock.close()
}
const rewriteMock = await startMockLlm({
  replies: { general: [rewriteReply("general")], single: [rewriteReply("single:train")] },
  sessionKeyOf: ({ messages }) => (messages.find((message) => message.role === "user")?.content.includes("# Target layer: single:") ? "single" : "general"),
})
let r3Exit = 1
try {
  r3Exit = await runCli("run-plan-rewrite", r3Args, rewriteMock.url)
} finally {
  await rewriteMock.close()
}

const before = {
  r1: await measure(join(EXP, "out/v3-mental/r1/proposal/reflect.prompt.txt")),
  r3General: await measure(join(EXP, "out/v3-mental/r3/proposal/rewrite.v3.general.prompt.txt")),
  r3Single: await measure(join(EXP, "out/v3-mental/r3/proposal/rewrite.v3.single.train.prompt.txt")),
}
const after = {
  r1: await measure(join(r1Out, "reflect.prompt.txt")),
  r3General: await measure(join(r3Out, "rewrite.v3.general.prompt.txt")),
  r3Single: await measure(join(r3Out, "rewrite.v3.single.train.prompt.txt")),
}
const report = {
  schema: "v3-offline-prompt-benchmark/1",
  outRoot,
  network: "loopback mock only; no remote model request",
  frozenInputReadOnly: EXP,
  exits: { r1: r1Exit, r3: r3Exit },
  before,
  after,
  userBudgetChecks: Object.fromEntries(Object.entries(after).map(([key, value]) => [key, (value as { userBytes: number }).userBytes <= 180_000])),
}
await writeFile(join(outRoot, "benchmark.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
console.log(JSON.stringify(report, null, 2))
