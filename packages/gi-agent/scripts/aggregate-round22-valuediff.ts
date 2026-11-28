// 聚合 round22-g53f 全部对局的 NN 胜率差分（valueDiff）点位，
// 输出"行动序号 × 胜率差分 / 当前预估胜率"按模型×臂分组的作图数据。
// 用法：pnpm exec gnx scripts/aggregate-round22-valuediff.ts
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = "../../output/plan-oneshot/round22-g53f"
const OUT = join(ROOT, "nn-valuediff")

interface Point {
  seq: number
  valueBefore?: number | null
  valueDelta?: number | null
  isValueCrash?: boolean
  valueCrossedPhaseBoundary?: boolean
}

interface Row {
  model: string
  arm: string
  seq: number
  n: number
  meanValueDelta: number
  meanWinrateBefore: number
  crashRate: number
}

// 收集 (model, arm, seq) → 点位列表
const acc = new Map<string, { deltas: number[]; befores: number[]; crashes: number }>()
let gamesRead = 0
let pointsUsed = 0
let pointsSkippedBoundary = 0
const warnings: string[] = []

const push = (model: string, arm: string, p: Point) => {
  if (p.valueDelta === undefined || p.valueDelta === null || p.valueBefore === undefined || p.valueBefore === null) return
  if (p.valueCrossedPhaseBoundary) {
    pointsSkippedBoundary++
    return
  }
  const key = `${model}|${arm}|${p.seq}`
  let a = acc.get(key)
  if (!a) {
    a = { deltas: [], befores: [], crashes: 0 }
    acc.set(key, a)
  }
  a.deltas.push(p.valueDelta)
  a.befores.push((p.valueBefore + 1) / 2) // tanh → winrate
  if (p.isValueCrash) a.crashes++
  pointsUsed++
}

const scanGroup = (groupDir: string, arm: string, g53fDeck: string, glmDeck: string) => {
  for (const game of readdirSync(groupDir)) {
    if (!game.startsWith("game-")) continue
    const gd = join(groupDir, game)
    for (const [file, model] of [
      ["plan_eval.nn.json", "g53f"],
      ["plan_eval.side1.json", "glm52"],
    ] as const) {
      const fp = join(gd, file)
      if (!existsSync(fp)) {
        warnings.push(`missing ${fp}`)
        continue
      }
      const data = JSON.parse(readFileSync(fp, "utf8"))
      for (const p of (data.points ?? []) as Point[]) push(model, arm, p)
      gamesRead++
    }
  }
}

for (const entry of readdirSync(join(ROOT, "games"))) {
  const m = entry.match(/^([a-z]+)\.(ctrl|anchor)\.g53f-vs-glm$/)
  if (!m) continue
  scanGroup(join(ROOT, "games", entry), m[2], m[1], m[1])
}
for (const arm of ["ctrl", "anchor"]) {
  const dir = join(ROOT, "xdeck", arm)
  for (const entry of readdirSync(dir)) {
    const m = entry.match(/^([a-z]+)-vs-([a-z]+)$/)
    if (!m) continue
    scanGroup(join(dir, entry), arm, m[1], m[2])
  }
}

const rows: Row[] = [...acc.entries()]
  .map(([key, a]) => {
    const [model, arm, seq] = key.split("|")
    const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length
    return {
      model,
      arm,
      seq: Number(seq),
      n: a.deltas.length,
      meanValueDelta: mean(a.deltas),
      meanWinrateBefore: mean(a.befores),
      crashRate: a.crashes / a.deltas.length,
    }
  })
  .sort((a, b) => a.model.localeCompare(b.model) || a.arm.localeCompare(b.arm) || a.seq - b.seq)

mkdirSync(OUT, { recursive: true })
const header = "model,arm,seq,n,meanValueDelta,meanWinrateBefore,crashRate"
const csv = [header, ...rows.map((r) => [r.model, r.arm, r.seq, r.n, r.meanValueDelta.toFixed(6), r.meanWinrateBefore.toFixed(6), r.crashRate.toFixed(6)].join(","))].join("\n") + "\n"
writeFileSync(join(OUT, "valuediff-by-seq.csv"), csv)
writeFileSync(
  join(OUT, "valuediff-by-seq.meta.json"),
  JSON.stringify({ gamesRead, pointsUsed, pointsSkippedBoundary, warnings }, null, 2) + "\n",
)
console.log(`games(侧)=${gamesRead} points=${pointsUsed} boundarySkipped=${pointsSkippedBoundary} rows=${rows.length}`)
if (warnings.length) console.log(`missing files: ${warnings.length} (首例 ${warnings[0]})`)
