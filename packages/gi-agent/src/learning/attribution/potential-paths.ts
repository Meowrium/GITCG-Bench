// Copyright (C) 2026 Meowrium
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
 * attribution 管线的输出目录解析。
 *
 * 约定：产物统一落 `<仓库根>/output/attribution-testdata/`（可用 `--out-dir` 覆盖）。
 * 仓库根通过向上寻找 `pnpm-workspace.yaml` 定位，使 CLI 在
 * `packages/gi-agent` 或仓库根任一 cwd 下运行都落到同一处。
 */

import { existsSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

/** 默认输出子目录（相对仓库根）。 */
export const DEFAULT_OUTPUT_SUBDIR = "output/attribution-testdata"

/** 从 `start` 向上寻找含 `pnpm-workspace.yaml` 的目录；找不到则回退 `start`。 */
export function resolveRepoRoot(start: string = process.cwd()): string {
  let current = resolve(start)
  for (;;) {
    if (existsSync(join(current, "pnpm-workspace.yaml"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) {
      return resolve(start)
    }
    current = parent
  }
}

/**
 * 解析输出目录：相对路径按**仓库根**解析（而非 cwd），并确保目录存在。
 */
export function resolveOutputDir(outDir?: string, repoRoot: string = resolveRepoRoot()): string {
  const target = outDir && outDir.length > 0 ? outDir : DEFAULT_OUTPUT_SUBDIR
  const abs = resolve(repoRoot, target)
  mkdirSync(abs, { recursive: true })
  return abs
}
