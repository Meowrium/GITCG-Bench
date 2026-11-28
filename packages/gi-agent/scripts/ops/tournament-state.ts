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
 * tournament-state — 编排状态（outRoot/state.json）读写（impl-spec-1 §3）。
 * state.json 是续跑真值来源：子命令启动时读，完成一批置位一批。
 *
 * P1（2026-11-05 正式矩阵修复）：独立 model-tournament invocation 曾用内存快照整体覆写
 * state.json，导致另一进程刚写入的 done key 丢失（冒烟 r0 的 2 批因此同 seed 重放）。
 * 现在每次落盘都：
 *   1) 获取跨进程排它锁（`<state>.lock`，O_EXCL 创建；超时/陈旧锁有诊断并可控窃取）；
 *   2) 在锁内重读磁盘最新 state；
 *   3) 按 key 合并 done（并集）、按 key/时间协调 failures（成功 key 清历史失败）；
 *      显式 clearFailure 会写持久化 tombstone（failureClearAt），合并时清除时刻不早于
 *      失败时刻的旧记录被丢弃——否则磁盘上的旧失败会在下一次保存时复活；
 *   4) 原子写盘；把合并结果回写进调用方对象，后续 isDone 能看到其他进程的完成；
 *   5) 释放锁。
 * 配置身份（configPath）不一致时拒绝合并写入，避免不同实验互相污染。
 *
 * key 约定（model-tournament.ts 各子命令）：
 *   author|<model>|<env>|single|<di>-vs-<dj>
 *   author|<model>|<env>|general|<di>
 *   author|<model>|<env>|manifest|<di>
 *   evolve|<model>|<env>|<di>|r<r>
 *   battle|r<r>|<env>|<pairDir>|<di>-vs-<dj>
 *   generation|r<r>（整代闸的合成失败；整代成功后应被清除）
 *   export|r<r>|<env>（导出按全量重建幂等，不置位；预留）
 *   analyze|<view>
 */

import { open, readFile, rename, mkdir, stat, unlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { hostname } from "node:os"

export interface TournamentFailure {
  /** 失败单元 key（同上约定） */
  key: string
  /** 所属子命令（author/evolve/battle/…） */
  subcommand: string
  /** 错误摘要（截断；不含凭据） */
  error: string
  at: string
}

export interface TournamentState {
  version: 1
  configPath: string
  done: Record<string, true>
  failures: TournamentFailure[]
  /**
   * 每个 key 最近一次显式清除失败的时刻（ISO 8601，`clearFailure` 写入的 tombstone）。
   * 可选字段：旧 version=1 state 没有它，按“从未清除”处理；新代码写盘时只有非空才落。
   * 合并规则：某 key 的最新失败 `at` 不晚于这里的时间 ⇒ 该失败被丢弃；晚于则保留。
   */
  failureClearAt?: Record<string, string>
}

/** 锁参数（主要供测试收紧等待；生产缺省 30s 超时 / 2min 陈旧窗口） */
export interface StateLockOptions {
  timeoutMs?: number
  staleMs?: number
  pollMs?: number
}

const LOCK_TIMEOUT_MS = 30_000
const LOCK_STALE_MS = 120_000
const LOCK_POLL_MS = 25

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 读取并净化 tombstone 表：只接受可解析的 ISO 时间，损坏项视为不存在。 */
function readFailureClearAt(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, at] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof at === "string" && Number.isFinite(Date.parse(at))) out[key] = at
  }
  return out
}

/** 载入 state.json；不存在或损坏（打印警告）→ 新建空状态 */
export async function loadState(path: string, configPath: string): Promise<TournamentState> {
  try {
    const raw = JSON.parse(await readFile(path, "utf-8")) as Partial<TournamentState>
    if (raw?.version === 1 && typeof raw.done === "object" && raw.done !== null) {
      const failureClearAt = readFailureClearAt(raw.failureClearAt)
      const failures = Array.isArray(raw.failures) ? raw.failures : []
      return {
        version: 1,
        configPath: typeof raw.configPath === "string" ? raw.configPath : configPath,
        done: raw.done as Record<string, true>,
        // 已被较新 tombstone 覆盖的失败在读取时即视为不存在（手工编辑/旧写入残留的兜底）。
        failures: failures.filter((failure) => !isClearedByTombstone(failure, failureClearAt[failure.key])),
        // 旧 state 无该字段时保持“没有这个键”，避免读入后写盘凭空多出空对象。
        ...(Object.keys(failureClearAt).length > 0 ? { failureClearAt } : {}),
      }
    }
    console.warn(`[state] ${path} 结构不认识（version=${String((raw as { version?: unknown })?.version)}）——按空状态重建`)
  } catch {
    // 首次运行：文件不存在
  }
  return { version: 1, configPath, done: {}, failures: [] }
}

/** 读取锁文件内容用于诊断；不可读时返回 null（`<state>.lock` 已被释放或损坏） */
async function readLockInfo(lockPath: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(lockPath, "utf-8")) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 获取跨进程排它锁。`O_EXCL` 创建是原子操作；已存在时按 mtime 判陈旧：
 * 超过 staleMs 视为前一个持锁进程异常退出，删除并记录诊断后重试；否则轮询等待。
 * 返回 release（幂等；只删除确实存在且内容仍为本进程的锁）。
 */
async function acquireStateLock(lockPath: string, options: StateLockOptions = {}): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS
  const staleMs = options.staleMs ?? LOCK_STALE_MS
  const pollMs = options.pollMs ?? LOCK_POLL_MS
  const startedAt = Date.now()
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`
  for (;;) {
    try {
      const handle = await open(lockPath, "wx")
      await handle.writeFile(`${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), token })}\n`, "utf-8")
      await handle.close()
      return async () => {
        const info = await readLockInfo(lockPath)
        if (info !== null && info.token !== token) return
        try {
          await unlink(lockPath)
        } catch {
          // 已被 stale 清理或他人释放：幂等
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "EEXIST") throw error
      let ageMs = Number.NaN
      try {
        ageMs = Date.now() - (await stat(lockPath)).mtimeMs
      } catch {
        // 锁在此刻被释放：直接重试
      }
      if (Number.isFinite(ageMs) && ageMs > staleMs) {
        const info = await readLockInfo(lockPath)
        console.warn(`[state] 检测到陈旧 state 锁（age=${Math.round(ageMs)}ms > ${staleMs}ms，持有者=${JSON.stringify(info)}）——窃取并继续`)
        try {
          await unlink(lockPath)
        } catch {
          // 竞争释放
        }
        continue
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(
          `state 锁等待超时（${timeoutMs}ms，锁=${lockPath}，持有者=${JSON.stringify(await readLockInfo(lockPath))}）`
          + "；如确认持锁进程已死可删除该 .lock 文件",
        )
      }
      await sleep(pollMs)
    }
  }
}

/** tombstone 是否覆盖该失败：清除时刻不早于失败时刻（同刻也算清除）⇒ 丢弃。 */
function isClearedByTombstone(failure: TournamentFailure, clearAt: string | undefined): boolean {
  if (clearAt === undefined) return false
  const failureMs = Date.parse(failure.at)
  const clearMs = Date.parse(clearAt)
  return Number.isFinite(failureMs) && Number.isFinite(clearMs) && clearMs >= failureMs
}

/** tombstone 按 key 协调：每个 key 取磁盘/内存中较新的清除时刻。 */
function mergeFailureClears(
  disk: Readonly<Record<string, string>>,
  memory: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...disk }
  for (const [key, at] of Object.entries(memory)) {
    const previous = merged[key]
    if (previous === undefined || Date.parse(at) >= Date.parse(previous)) merged[key] = at
  }
  return merged
}

/**
 * failures 按 key 协调：时间较新者保留；已成功的 key 一律丢弃。
 * `failureClearAt` 是显式清除的 tombstone——最新失败不晚于清除时刻 ⇒ 视为已清除；
 * 清除之后重新记录的新失败（`at` 更晚）仍保留。
 */
function mergeFailures(
  disk: readonly TournamentFailure[],
  memory: readonly TournamentFailure[],
  done: Readonly<Record<string, true>>,
  failureClearAt: Readonly<Record<string, string>>,
): TournamentFailure[] {
  const byKey = new Map<string, TournamentFailure>()
  for (const failure of [...disk, ...memory]) {
    const previous = byKey.get(failure.key)
    if (previous === undefined || Date.parse(failure.at) >= Date.parse(previous.at)) {
      byKey.set(failure.key, failure)
    }
  }
  return [...byKey.values()].filter((failure) =>
    done[failure.key] !== true && !isClearedByTombstone(failure, failureClearAt[failure.key]))
}

/**
 * 原子写入并合并磁盘上的最新状态。锁、合并与诊断是 P1 的全部实现；调用方无需自己做锁。
 * 合并后的 done/failures 会回写进 `state`（同一对象），因此后续 isDone/失败列表立即一致。
 * `lockOptions` 仅测试使用；生产走缺省值。
 */
export async function saveState(
  path: string,
  state: TournamentState,
  lockOptions: StateLockOptions = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const lockPath = `${path}.lock`
  const release = await acquireStateLock(lockPath, lockOptions)
  try {
    const disk = await loadState(path, state.configPath)
    if (disk.configPath.length > 0 && state.configPath.length > 0 && disk.configPath !== state.configPath) {
      throw new Error(
        `state 配置身份不一致：磁盘 configPath=${JSON.stringify(disk.configPath)}，本次=${JSON.stringify(state.configPath)}；`
        + "拒绝合并写入（不同实验不得共用 state.json）",
      )
    }
    const done: Record<string, true> = { ...disk.done, ...state.done }
    // 规范化内存侧 tombstone（调用方可能手工构造/读到旧数据），再与磁盘按 key 取较新清除时刻。
    const memoryClears = readFailureClearAt(state.failureClearAt)
    const failureClearAt = mergeFailureClears(disk.failureClearAt ?? {}, memoryClears)
    const failures = mergeFailures(disk.failures, state.failures, done, failureClearAt)
    const merged: TournamentState = {
      version: 1,
      configPath: state.configPath.length > 0 ? state.configPath : disk.configPath,
      done,
      failures,
    }
    // 只有非空才落字段：旧 state 的读写形状保持不变，旧版本读取时也不会多出空对象。
    if (Object.keys(failureClearAt).length > 0) merged.failureClearAt = failureClearAt
    const text = `${JSON.stringify(merged, null, 2)}\n`
    const tmp = `${path}.tmp`
    try {
      await writeFile(tmp, text, "utf-8")
      await rename(tmp, path)
    } catch {
      await writeFile(path, text, "utf-8")
    }
    // 回写合并结果：其他进程写入的 done 进入本进程内存快照。
    // 注意：必须**原地合并**，不能 `state.done = merged.done`——并行 worker 可能在
    // saveState 的 await 窗口里刚 markDone，替换对象会丢掉那次写入（P1 并发回归）。
    for (const key of Object.keys(merged.done)) {
      if (state.done[key] !== true) state.done[key] = true
    }
    // failures 不回灌磁盘旧值：内存里的 markDone 已按 key 清除本进程成功项，
    // 磁盘侧由下次合并继续协调；避免把并行 worker 刚记录的失败覆盖掉。
    // 但要让内存与落盘判定一致：被 done 或较新 tombstone 覆盖的失败不得留在内存。
    state.failures = state.failures.filter((failure) =>
      merged.done[failure.key] !== true && !isClearedByTombstone(failure, failureClearAt[failure.key]))
    // tombstone 同样原地合并：并发 clearFailure 在 await 窗口里写入的清除时刻不能被覆盖。
    if (Object.keys(failureClearAt).length > 0) {
      const clears = state.failureClearAt ?? (state.failureClearAt = {})
      for (const [key, at] of Object.entries(failureClearAt)) {
        const previous = clears[key]
        if (previous === undefined || Date.parse(at) >= Date.parse(previous)) clears[key] = at
      }
    }
    if (merged.configPath.length > 0) state.configPath = merged.configPath
  } finally {
    await release()
  }
}

export function isDone(state: TournamentState, key: string): boolean {
  return state.done[key] === true
}

export function markDone(state: TournamentState, key: string): void {
  state.done[key] = true
  // 单元成功即清其历史失败记录（重跑补缺成功后失败清单不残留）
  state.failures = state.failures.filter((f) => f.key !== key)
}

/** 记录失败（同 key 去重——保留最近一条） */
export function recordFailure(
  state: TournamentState,
  key: string,
  subcommand: string,
  error: string,
): void {
  state.failures = state.failures.filter((f) => f.key !== key)
  const clearAt = state.failureClearAt?.[key]
  const clearMs = clearAt === undefined ? Number.NaN : Date.parse(clearAt)
  const nowMs = Date.now()
  // 清除与重新记录可能落在同一毫秒（或本机时钟回拨）：新失败的 at 必须严格晚于
  // tombstone，否则合并会把它当作“清除前的旧失败”丢弃。
  const atMs = Number.isFinite(clearMs) && nowMs <= clearMs ? clearMs + 1 : nowMs
  state.failures.push({
    key,
    subcommand,
    error: error.length > 2000 ? `${error.slice(0, 2000)}…（截断）` : error,
    at: new Date(atMs).toISOString(),
  })
}

/**
 * 清除某个 key 的历史失败（如整代成功后的合成 generation|r 失败）。
 * 同时写持久化 tombstone：只删内存数组不足以阻止 saveState 把磁盘旧记录合并回来。
 * 清除时刻取“当前时间”与被清失败 at 的较大者，保证该失败一定被判为已清除；
 * 之后 recordFailure 若同 key 再记录，会使用严格更晚的 at，从而不会被误删。
 */
export function clearFailure(state: TournamentState, key: string): void {
  const nowMs = Date.now()
  let clearMs = nowMs
  for (const failure of state.failures) {
    if (failure.key !== key) continue
    const failureMs = Date.parse(failure.at)
    if (Number.isFinite(failureMs) && failureMs > clearMs) clearMs = failureMs
  }
  state.failures = state.failures.filter((f) => f.key !== key)
  const clears = state.failureClearAt ?? (state.failureClearAt = {})
  const previous = clears[key]
  const previousMs = previous === undefined ? Number.NaN : Date.parse(previous)
  if (!Number.isFinite(previousMs) || previousMs <= clearMs) {
    clears[key] = new Date(clearMs).toISOString()
  }
}

/** 统计某前缀下的完成数 */
export function countDone(state: TournamentState, prefix: string): number {
  return Object.keys(state.done).filter((k) => k.startsWith(prefix)).length
}
