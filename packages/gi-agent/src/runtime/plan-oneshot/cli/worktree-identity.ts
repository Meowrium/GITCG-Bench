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
 * 代码身份：HEAD **加** 完整工作树差异哈希。
 *
 * 只写 `codeCommit` 不足以证明「跑的是哪份代码」——当实验在脏工作树运行时，
 * 同一 HEAD 的两条不同工作树会看起来一样。这里把工作树也折进一个哈希：
 *
 *   worktreeSha256 = sha256(JSON({ repoRoot, head, statusSha256, diffSha256, untrackedSha256, changedFiles }))
 *
 * - `repoRoot`：`git rev-parse --show-toplevel`（**未跟踪文件的路径相对仓库根**，不是相对调用方
 *   的子目录）；
 * - `status`：`git status --porcelain -z -uall` 的解析结果（路径 + 状态码）；
 * - `diffSha256`：`git diff HEAD --binary` 全文的 sha256（已跟踪文件的全部改动，含暂存）；
 * - `untracked`：未跟踪且**非 ignored** 文件的逐文件 sha256；
 * - `complete`：HEAD / status / diff 都取到，**且每个未跟踪文件的内容哈希都读到了**。
 */

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { sha256Hex } from "./llm.js"

export interface WorktreeIdentity {
  /** git 仓库根（未跟踪文件路径的解析基准） */
  repoRoot: string | null
  head: string | null
  headShort: string | null
  dirty: boolean
  /** 改动/未跟踪文件数（`git status --porcelain` 行数） */
  changedFiles: number
  statusSha256: string
  diffSha256: string | null
  untrackedSha256: string | null
  /** 未跟踪文件里内容没读到的个数（>0 ⇒ complete=false） */
  unreadableUntracked: number
  /** 综合身份（HEAD 之外还覆盖工作树差异） */
  worktreeSha256: string
  /** HEAD / status / diff 都取到，且每个未跟踪文件内容都读到了 */
  complete: boolean
}

function git(cwd: string, args: readonly string[]): string | null {
  const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0 || typeof result.stdout !== "string") return null
  return result.stdout
}

function statusEntries(raw: string): Array<{ status: string; path: string }> {
  const entries: Array<{ status: string; path: string }> = []
  for (const record of raw.split("\0")) {
    if (record.length < 4) continue
    const status = record.slice(0, 2)
    const path = record.slice(3)
    entries.push({ status, path })
  }
  return entries.sort((left, right) => (left.path === right.path ? left.status.localeCompare(right.status) : left.path.localeCompare(right.path)))
}

export function worktreeIdentityAt(cwd: string): WorktreeIdentity {
  // 未跟踪文件的路径来自 `git status`，**相对仓库根**；调用方可能传的是子目录
  // （`PKG_ROOT = packages/gi-agent`），必须先解析仓库根再拼路径。
  const repoRoot = git(cwd, ["rev-parse", "--show-toplevel"])?.trim() ?? null
  const root = repoRoot ?? cwd
  const headFull = git(root, ["rev-parse", "HEAD"])?.trim() ?? null
  const headShort = git(root, ["rev-parse", "--short=12", "HEAD"])?.trim() ?? null
  const statusRaw = git(root, ["status", "--porcelain", "-z", "-uall"])
  const diffRaw = git(root, ["diff", "HEAD", "--binary"])
  const entries = statusRaw === null ? [] : statusEntries(statusRaw)
  const untracked: Array<{ path: string; sha256: string | null }> = []
  for (const entry of entries) {
    if (entry.status !== "??") continue
    const path = join(root, entry.path)
    let sha: string | null = null
    try {
      if (existsSync(path) && statSync(path).isFile()) sha = sha256Hex(readFileSync(path, "utf-8"))
    } catch {
      sha = null
    }
    untracked.push({ path: entry.path, sha256: sha })
  }
  const unreadableUntracked = untracked.filter((item) => item.sha256 === null).length
  const statusSha256 = sha256Hex(JSON.stringify(entries))
  const diffSha256 = diffRaw === null ? null : sha256Hex(diffRaw)
  const untrackedSha256 = sha256Hex(JSON.stringify(untracked))
  // complete 必须同时覆盖 tracked 与 untracked 的内容：未跟踪文件读不到内容时不得声明完整
  const complete = headFull !== null && statusRaw !== null && diffRaw !== null && unreadableUntracked === 0
  return {
    repoRoot,
    head: headFull,
    headShort,
    dirty: entries.length > 0,
    changedFiles: entries.length,
    statusSha256,
    diffSha256,
    untrackedSha256,
    unreadableUntracked,
    worktreeSha256: sha256Hex(
      JSON.stringify({
        repoRoot,
        head: headFull,
        statusSha256,
        diffSha256,
        untrackedSha256,
        changedFiles: entries.length,
      }),
    ),
    complete,
  }
}

export function describeWorktreeIdentity(identity: WorktreeIdentity): Record<string, unknown> {
  return {
    repoRoot: identity.repoRoot,
    head: identity.head,
    headShort: identity.headShort,
    dirty: identity.dirty,
    changedFiles: identity.changedFiles,
    statusSha256: identity.statusSha256,
    diffSha256: identity.diffSha256,
    untrackedSha256: identity.untrackedSha256,
    unreadableUntracked: identity.unreadableUntracked,
    worktreeSha256: identity.worktreeSha256,
    complete: identity.complete,
    note:
      "worktreeSha256 覆盖 HEAD + 已跟踪改动 + 未跟踪未忽略文件的**内容**（路径按仓库根解析）；" +
      "只写 HEAD 不能代表实际代码；未跟踪文件有读不到内容时 complete=false",
  }
}
