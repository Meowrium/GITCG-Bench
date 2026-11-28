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

/** 代际 manifest 的唯一文件名约定；批配置不得退读可变 portfolio.json。 */
export function portfolioManifestFileName(round: number): string {
  if (!Number.isInteger(round) || round < 0) throw new Error(`代次必须是非负整数：${round}`)
  return `portfolio.r${round}.json`
}

export function incompleteBattleRounds(
  specs: ReadonlyArray<{ round: number; key: string }>,
  isDone: (key: string) => boolean,
): number[] {
  const byRound = new Map<number, { total: number; done: number }>()
  for (const spec of specs) {
    const row = byRound.get(spec.round) ?? { total: 0, done: 0 }
    row.total++
    if (isDone(spec.key)) row.done++
    byRound.set(spec.round, row)
  }
  return [...byRound]
    .filter(([, row]) => row.done > 0 && row.done < row.total)
    .map(([round]) => round)
    .sort((a, b) => a - b)
}
