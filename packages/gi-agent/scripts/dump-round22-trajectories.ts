// 导出 round22-g53f 全部对局的逐决策点轨线数据（每局每侧一条轨线）。
// 输出 nn-valuediff/trajectories.csv：group,game,model,arm,deck,seq,winrateBefore,valueDelta,isValueCrash,crossedBoundary
// 用法：pnpm exec gnx scripts/dump-round22-trajectories.ts
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const ROOT = "../../output/plan-oneshot/round22-g53f"
const OUT = join(ROOT, "nn-valuediff")

interface Point {
  seq: number
  round: number
  valueBefore?: number | null
  valueDelta?: number | null
  isValueCrash?: boolean
  valueCrossedPhaseBoundary?: boolean
}

const lines: string[] = ["group,game,model,arm,deck,round,actionIdx,seq,winrateBefore,valueDelta,isValueCrash,crossedBoundary"]
let games = 0
let points = 0

const scanGroup = (groupName: string, groupDir: string, arm: string, g53fDeck: string, glmDeck: string) => {
  for (const game of readdirSync(groupDir)) {
    if (!game.startsWith("game-")) continue
    const gd = join(groupDir, game)
    for (const [file, model, deck] of [
      ["plan_eval.nn.json", "g53f", g53fDeck],
      ["plan_eval.side1.json", "glm52", glmDeck],
    ] as const) {
      const fp = join(gd, file)
      if (!existsSync(fp)) continue
      const data = JSON.parse(readFileSync(fp, "utf8"))
      // 派生"回合内第 k 次行动决策"（turn 字段只是 side 0/1，不含此信息）：
      // 按 seq 升序，同 (game, round) 内自增
      const pts = ((data.points ?? []) as Point[]).slice().sort((a, b) => a.seq - b.seq)
      let curRound = -1
      let actionIdx = 0
      for (const p of pts) {
        if (p.valueBefore === undefined || p.valueBefore === null) continue
        if (p.round !== curRound) {
          curRound = p.round
          actionIdx = 0
        }
        actionIdx++
        const wr = ((p.valueBefore + 1) / 2).toFixed(6)
        const vd = p.valueDelta === undefined || p.valueDelta === null ? "" : p.valueDelta.toFixed(6)
        lines.push([groupName, game, model, arm, deck, p.round, actionIdx, p.seq, wr, vd, p.isValueCrash ? 1 : 0, p.valueCrossedPhaseBoundary ? 1 : 0].join(","))
        points++
      }
      games++
    }
  }
}

for (const entry of readdirSync(join(ROOT, "games"))) {
  const m = entry.match(/^([a-z]+)\.(ctrl|anchor)\.g53f-vs-glm$/)
  if (!m) continue
  scanGroup(entry, join(ROOT, "games", entry), m[2], m[1], m[1])
}
for (const arm of ["ctrl", "anchor"]) {
  const dir = join(ROOT, "xdeck", arm)
  for (const entry of readdirSync(dir)) {
    const m = entry.match(/^([a-z]+)-vs-([a-z]+)$/)
    if (!m) continue
    scanGroup(`${arm}.${entry}`, join(dir, entry), arm, m[1], m[2])
  }
}

mkdirSync(OUT, { recursive: true })
writeFileSync(join(OUT, "trajectories.csv"), lines.join("\n") + "\n")
console.log(`gameSides=${games} points=${points} -> ${join(OUT, "trajectories.csv")}`)
