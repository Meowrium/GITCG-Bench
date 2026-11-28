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
 * 包级 vitest 配置：**只补一条 exclude**（`output/**`），其余继承仓库根配置。
 *
 * 为什么需要它：本包的 `output/` 是实验产物树（被 `.gitignore` 忽略，数十万文件）。
 * vitest 的默认 `include` 会从包根递归遍历，未排除该目录时 `pnpm test` /
 * `pnpm exec vitest run <任意文件>` 都会卡在扫描阶段（实测 >20 分钟无输出；
 * 与测试内容无关，任一既有测试文件同样挂起）。排除产物树后同一批文件秒级完成。
 *
 * 继承口径：`mergeConfig` + 根配置本身 ⇒ `setupFiles`（jest-extended 匹配器）、
 * `ssr.resolve.conditions`（`development` 条件解析 `@gi-tcg/*` 源码）、`bun:test` 别名
 * 全部保持不变；这里只替换 `test.exclude`，并显式保留 vitest 的内置默认项
 * （`node_modules` / `dist` / `cypress`），避免覆盖默认排除导致跑进依赖目录。
 */

import { defineConfig, mergeConfig } from "vitest/config"
import baseConfig from "../../vitest.config.ts"

const DEFAULT_EXCLUDES = [
  "**/node_modules/**",
  "**/dist/**",
  "**/cypress/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
]

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      // 产物树不是测试：扫描它会拖死默认 include
      exclude: [...DEFAULT_EXCLUDES, "**/output/**"],
    },
  }),
)
