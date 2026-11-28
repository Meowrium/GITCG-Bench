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
 * late-play-feasibility — 「回合末零收益打出（late-play）」P0 读数的**薄壳 CLI**
 * （提案 `docs/records/proposed/feature/2026-10-20-late-play-zero-value-detection.md`
 * §10 四条评审决议的先行版）。
 *
 * **2026-10-20 抽取**：全部计算搬到 `src/runtime/plan-oneshot/late-play.ts`（reflect 的
 * `# Late-play evidence` 证据段与 CLI 共用同一份读数逻辑，禁止第二份实现）。本文件只剩
 * 三件事：解析旗标、调 `analyzeLatePlay`、把 `late-play-report.json` / `late-play-tables.md`
 * 落盘并打 console。**读数、判据、schema 全在内核里**，改判据请改内核（两侧同时生效）。
 *
 * 只读 run 目录 + 只写 `--out`，不改任何现有管线代码，不新增对局。
 * 旗标：`--run-dir <dir>[,<dir>...]`（必填）/ `--side 0|1`（缺省 0）/
 *      `--out <dir>`（缺省打 stdout）/ `--control-run-dir <dir>[,...]`（体积对账）。
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { analyzeLatePlay, pct, renderLatePlayTables, type Side } from "../../../src/runtime/plan-oneshot/late-play.js"

// ── CLI ───────────────────────────────────────────────────────────────

interface Cli {
  runDirs: string[]
  /** 通道关的对照 run 目录（可选；同 basename + 同 game 目录名逐局配对，只用于体积对账） */
  controlRunDirs: string[]
  side: Side
  outDir: string | null
}

function parseCli(argv: readonly string[]): Cli {
  const runDirs: string[] = []
  const controlRunDirs: string[] = []
  let side: Side = 0
  let outDir: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const takeValue = (): string => {
      const next = argv[++i]
      if (next === undefined) throw new Error(`旗标 ${arg} 缺参数`)
      return next
    }
    if (arg === "--run-dir") {
      for (const part of takeValue().split(",")) {
        const trimmed = part.trim()
        if (trimmed !== "") runDirs.push(trimmed)
      }
    } else if (arg === "--control-run-dir") {
      for (const part of takeValue().split(",")) {
        const trimmed = part.trim()
        if (trimmed !== "") controlRunDirs.push(trimmed)
      }
    } else if (arg === "--side") {
      const raw = takeValue()
      if (raw !== "0" && raw !== "1") throw new Error(`--side 只能是 0 或 1（收到 ${raw}）`)
      side = raw === "1" ? 1 : 0
    } else if (arg === "--out") {
      outDir = takeValue()
    } else if (arg === "--help" || arg === "-h") {
      console.log("usage: gnx scripts/analysis/late-play/feasibility.ts --run-dir <dir>[,<dir>...] [--side 0|1] [--out <dir>] [--control-run-dir <dir>[,<dir>...]]")
      process.exit(0)
    } else {
      throw new Error(`未知旗标：${arg}`)
    }
  }
  if (runDirs.length === 0) {
    throw new Error("缺 --run-dir（至少一个 plan:batch run 目录，含 game-*/）")
  }
  return { runDirs, controlRunDirs, side, outDir }
}


// ── 主入口 ────────────────────────────────────────────────────────────

const cli = parseCli(process.argv.slice(2))
const report = await analyzeLatePlay({
  runDirs: cli.runDirs,
  controlRunDirs: cli.controlRunDirs,
  side: cli.side,
})

const lines: string[] = [
  "# late-play P0 可行性读数（机器生成）",
  "",
  `- generatedAt: ${report.generatedAt}`,
  `- dataSource.runDirs: ${report.dataSource.runDirs.join(" ; ")}`,
  `- 事件牌分母 n=${report.eventCoverage.rows.length}；playCard 点 n=${report.classes.points}；局数 n=${report.wChain.games}`,
  `- triggerDerived 覆盖 ${report.eventCoverage.withTriggerDerived}/${report.eventCoverage.rows.length} = ${pct(report.eventCoverage.triggerDerivedShare)}；本回合窗口可派生 ${report.eventCoverage.thisTurnWindowDerivable}（${pct(report.eventCoverage.thisTurnWindowShare)}）`,
  `- 变异流可用局 ${report.wChain.gamesWithMutations}/${report.wChain.games}；降级口径可得点 ${report.wChain.pointsWithSnapshotW}/${report.classes.points}`,
  `- 归属链：${report.wChain.attributionLevel}（实例级点 ${report.wChain.instanceAttributionPoints} / 旧链点 ${report.wChain.legacyPoints}）；ΣW = ${report.wChain.wMutationSum}，事件牌点 = ${report.wChain.eventCardPoints}，指纹相等 = ${report.wChain.wMutationEqualsEventCardPoints}`,
  `- engineNoEffect（机制子集，不并入 A/B/C）：${report.classes.engineNoEffectHits}/${report.classes.engineNoEffectDenominator} = ${pct(report.classes.engineNoEffectShare)}`,
  `- EM 通道（x 字段）：带通道局 ${report.wChain.emChannel.gamesWithChannel}/${report.wChain.emChannel.gamesTotal}，批 ${report.wChain.emChannel.batches}，EM ${report.wChain.emChannel.mutations} 条；ΣW_em = ${report.classes.wEmSum}（├ skillUsed ${report.classes.wEmSkillUsedSum} / damage ${report.classes.wEmDamageSum}+heal ${report.classes.wEmHealSum} / var ${report.classes.wEmModifyEntityVarSum} / attach ${report.classes.wEmCreateAttachmentSum} / other ${report.classes.wEmOtherSum}）；事件牌 W_em>0 点 = ${report.classes.eventCardPointsWithEmAttribution}，事件牌 ΣW_em = ${report.classes.eventCardWEmSum}`,
  "",
  renderLatePlayTables(report),
]
if (report.warnings.length > 0) {
  lines.push("## 告警", "")
  for (const w of report.warnings) lines.push(`- ${w}`)
  lines.push("")
}
const json = `${JSON.stringify(report, null, 2)}\n`
const tables = lines.join("\n")

if (cli.outDir === null) {
  console.log(tables)
} else {
  await mkdir(cli.outDir, { recursive: true })
  await writeFile(join(cli.outDir, "late-play-report.json"), json, "utf-8")
  await writeFile(join(cli.outDir, "late-play-tables.md"), tables, "utf-8")
  console.log(`[late-play-feasibility] 产物：${join(cli.outDir, "late-play-report.json")}`)
  console.log(`[late-play-feasibility] 产物：${join(cli.outDir, "late-play-tables.md")}`)
  console.log(`[late-play-feasibility] 事件牌 n=${report.eventCoverage.rows.length} triggerDerived=${report.eventCoverage.withTriggerDerived} 窗口可派生=${report.eventCoverage.thisTurnWindowDerivable}`)
  console.log(`[late-play-feasibility] playCard 点 n=${report.classes.points} C=${report.classes.cHits} 变异流可用局=${report.wChain.gamesWithMutations}/${report.wChain.games} 降级可得点=${report.wChain.pointsWithSnapshotW}`)
  console.log(`[late-play-feasibility] 归属链=${report.wChain.attributionLevel} 实例级点=${report.wChain.instanceAttributionPoints} 旧链点=${report.wChain.legacyPoints} ΣW=${report.wChain.wMutationSum} 事件牌点=${report.wChain.eventCardPoints} 指纹相等=${report.wChain.wMutationEqualsEventCardPoints}`)
  console.log(`[late-play-feasibility] EM 通道局=${report.wChain.emChannel.gamesWithChannel}/${report.wChain.emChannel.gamesTotal} EM=${report.wChain.emChannel.mutations} ΣW_em=${report.classes.wEmSum}(skillUsed ${report.classes.wEmSkillUsedSum}) 事件牌ΣW_em=${report.classes.eventCardWEmSum} 体积比=${report.wChain.emChannel.volume.ratio === null ? "n/a" : report.wChain.emChannel.volume.ratio.toFixed(2)}`)
  console.log(`[late-play-feasibility] engineNoEffect=${report.classes.engineNoEffectHits}/${report.classes.engineNoEffectDenominator} weakAnchor=${report.perRun.map((r) => `${r.label}:${r.weakAnchor === null ? "n/a" : r.weakAnchor}`).join(",")}`)
  if (report.warnings.length > 0) console.log(`[late-play-feasibility] 告警 ${report.warnings.length} 条（见产物 warnings）`)
}
