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
 * worktreeIdentityAt 的契约：
 *
 * 1. 未跟踪文件的路径按**仓库根**解析（调用方常传子目录如 packages/gi-agent）；
 * 2. 改任一未跟踪源文件的内容 ⇒ worktreeSha256 必变；
 * 3. complete=true 只有在已跟踪与未跟踪内容都纳入时才可声明。
 *
 * 用临时 git 仓库做夹具，不碰真实工作树。
 */

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { worktreeIdentityAt } from "./worktree-identity.js"

const created: string[] = []

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf-8",
  })
  if (result.status !== 0) throw new Error("git failed: " + args.join(" ") + " " + String(result.stderr))
}

function repo(): { root: string; subdir: string } {
  const root = mkdtempSync(join(tmpdir(), "wt-identity-"))
  created.push(root)
  git(root, ["init", "-q"])
  writeFileSync(join(root, "tracked.txt"), "v1\n", "utf-8")
  mkdirSync(join(root, "packages", "gi-agent"), { recursive: true })
  git(root, ["add", "tracked.txt"])
  git(root, ["commit", "-q", "-m", "init"])
  writeFileSync(join(root, "untracked-src.ts"), "export const a = 1\n", "utf-8")
  return { root, subdir: join(root, "packages", "gi-agent") }
}

afterEach(() => {
  for (const root of created.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // Windows 上偶发占用：留 temp 目录不影响断言
    }
  }
})

describe("worktreeIdentityAt：仓库根与未跟踪内容", () => {
  it("从子目录调用也能读到未跟踪文件内容（complete=true、unreadable=0）", () => {
    const { root, subdir } = repo()
    const identity = worktreeIdentityAt(subdir)
    expect(identity.repoRoot).not.toBeNull()
    expect(identity.repoRoot?.endsWith("wt-identity-" + identity.repoRoot?.split("wt-identity-")[1])).toBe(true)
    expect(identity.complete).toBe(true)
    expect(identity.unreadableUntracked).toBe(0)
    expect(identity.changedFiles).toBe(1)
    expect(identity.untrackedSha256).not.toBeNull()
    void root
  })

  it("改未跟踪文件内容 ⇒ worktreeSha256 必变（同集合、不同内容）", () => {
    const { root, subdir } = repo()
    const before = worktreeIdentityAt(subdir)
    writeFileSync(join(root, "untracked-src.ts"), "export const a = 2\n", "utf-8")
    const after = worktreeIdentityAt(subdir)
    expect(after.statusSha256).toBe(before.statusSha256)
    expect(after.diffSha256).toBe(before.diffSha256)
    expect(after.untrackedSha256).not.toBe(before.untrackedSha256)
    expect(after.worktreeSha256).not.toBe(before.worktreeSha256)
  })

  it("改已跟踪文件内容同样改变 worktreeSha256", () => {
    const { root, subdir } = repo()
    const before = worktreeIdentityAt(subdir)
    writeFileSync(join(root, "tracked.txt"), "v2\n", "utf-8")
    const after = worktreeIdentityAt(subdir)
    expect(after.diffSha256).not.toBe(before.diffSha256)
    expect(after.worktreeSha256).not.toBe(before.worktreeSha256)
  })

  it("新增未跟踪文件同样改变 worktreeSha256", () => {
    const { root, subdir } = repo()
    const before = worktreeIdentityAt(subdir)
    writeFileSync(join(root, "extra.ts"), "export const b = 1\n", "utf-8")
    const after = worktreeIdentityAt(subdir)
    expect(after.changedFiles).toBe(before.changedFiles + 1)
    expect(after.worktreeSha256).not.toBe(before.worktreeSha256)
  })

  it("同一仓库从根与从 packages/gi-agent 都读到同一身份（不得依赖 cwd）", () => {
    const { root, subdir } = repo()
    const fromRoot = worktreeIdentityAt(root)
    const fromPackage = worktreeIdentityAt(subdir)
    expect(fromRoot.complete).toBe(true)
    expect(fromRoot.unreadableUntracked).toBe(0)
    expect(fromRoot.changedFiles).toBe(1)
    expect(fromPackage.changedFiles).toBe(fromRoot.changedFiles)
    // 同一仓库、同一工作树：两条路径必须给出同一个身份
    expect(fromPackage.repoRoot).toBe(fromRoot.repoRoot)
    expect(fromPackage.worktreeSha256).toBe(fromRoot.worktreeSha256)
    expect(fromPackage.untrackedSha256).toBe(fromRoot.untrackedSha256)
  })
})
