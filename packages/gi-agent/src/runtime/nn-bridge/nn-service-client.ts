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
 * nn-service-client — 外部 NN policy 服务（aibridge policy_service.py）的
 * stdio JSON-lines 客户端。
 *
 * 该服务包装闭源的 clean_genius_AI 冻结 PPO checkpoint（仅 v6.3.0 词表），
 * 只依赖 torch + 桥接纯策略链路，不做平台连接、不做本地模拟。
 * 进程模型：单例常驻子进程，逐行 JSON 请求/响应（reqId 配对）。
 */

import { spawn, type ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { createInterface } from "node:readline"
import { resolve } from "node:path"

/** stderr 直接 inherit 到父进程（服务日志可见），stdio 三元组类型随之变化 */
type ServiceProcess = ChildProcessByStdio<Writable, Readable, null>

/**
 * 默认桥接配置：仓库内 `aibridge - 副本/aibridge - 副本/` + 其 .venv。
 * 可用环境变量覆盖：NN_BRIDGE_ROOT（桥接工程根）、NN_POLICY_PYTHON（解释器）。
 */
export function defaultNnServiceConfig(overrides?: Partial<NnServiceConfig>): NnServiceConfig {
  // 本文件位于 packages/gi-agent/src/runtime/nn-bridge/ → 仓库根为上 5 级
  // （仅供 gnx 源码运行的 CLI 使用；构建产物 dist 层级不同，勿在 dist 下用默认值）
  const repoRoot = resolve(import.meta.dirname, "..", "..", "..", "..", "..")
  const bridgeRoot = overrides?.bridgeRoot
    ?? process.env.NN_BRIDGE_ROOT
    ?? resolve(repoRoot, "aibridge - 副本", "aibridge - 副本")
  return {
    pythonPath: overrides?.pythonPath
      ?? process.env.NN_POLICY_PYTHON
      ?? resolve(bridgeRoot, ".venv", "Scripts", "python.exe"),
    bridgeRoot,
    ...overrides,
  }
}

export interface NnServiceConfig {
  /** venv 内 python 解释器路径 */
  pythonPath: string
  /** aibridge 工程根（含 src/gi_ai_bridge、weights/、generated/、config/） */
  bridgeRoot: string
  weightsArchive?: string
  /** 权重 zip 内成员名（UTF-8，将转 base64 传递以避开 Windows argv 编码问题） */
  weightsMemberContains?: string
  cleanSourceArchive?: string
  mappingReport?: string
  staticCatalog?: string
  reviewedMappings?: string
  cacheDir?: string
  device?: string
  /** ready 等待超时（默认 120s，CPU 加载 150MB checkpoint 实测 <30s） */
  readyTimeoutMs?: number
}

export interface NnDecideResult {
  /** core RpcResponse 形状：{ response: { $case, value } } */
  response: unknown
  topCandidateIndex: number | null
  ranking: {
    model_value?: number | null
    candidate_count?: number
    used_model_selection?: boolean | null
    tactical_search_reason?: string | null
    error?: string | null
    decisions?: Array<{
      rank: number
      candidate_index: number
      case: string
      score: number | null
      model_action_index?: number | null
      used_fallback?: boolean
    }>
  }
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void
  reject: (reason: Error) => void
}

export class NnServiceClient {
  private proc: ServiceProcess | null = null
  private nextReqId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private closed = false

  private constructor(private readonly config: NnServiceConfig) {}

  static async start(config: NnServiceConfig): Promise<NnServiceClient> {
    const client = new NnServiceClient(config)
    await client.spawnAndWaitReady()
    return client
  }

  private async spawnAndWaitReady(): Promise<void> {
    const c = this.config
    const memberB64 = Buffer.from(
      c.weightsMemberContains ?? "带支付骰子策略", "utf-8",
    ).toString("base64")
    const join = (...parts: string[]) => [c.bridgeRoot, ...parts].join("/")
    const args = [
      "-u", "-m", "gi_ai_bridge.policy_service",
      "--weights-archive", c.weightsArchive ?? join("weights", "default.zip"),
      "--weights-member-contains-base64", memberB64,
      "--clean-source-archive", c.cleanSourceArchive ?? join("weights", "clean_genius_AI-master.zip"),
      "--mapping-report", c.mappingReport ?? join("generated", "automatic_mapping.json"),
      "--static-catalog", c.staticCatalog ?? join("generated", "static_data_catalog.json"),
      "--reviewed-mappings", c.reviewedMappings ?? join("config", "reviewed_mappings_v6.3.0.json"),
      "--cache-dir", c.cacheDir ?? join(".cache", "model"),
      "--device", c.device ?? "cpu",
    ]
    const proc = spawn(c.pythonPath, args, {
      cwd: c.bridgeRoot,
      env: {
        ...process.env,
        PYTHONPATH: join("src"),
        PYTHONUTF8: "1",
      },
      stdio: ["pipe", "pipe", "inherit"],
    })
    this.proc = proc

    const readyPromise = new Promise<void>((resolve, reject) => {
      const rl = createInterface({ input: proc.stdout })
      const timer = setTimeout(
        () => reject(new Error("nn policy service ready timeout")),
        this.config.readyTimeoutMs ?? 120_000,
      )
      rl.on("line", (line) => {
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line) as Record<string, unknown>
        } catch {
          return
        }
        if (msg.type === "ready") {
          clearTimeout(timer)
          resolve()
          return
        }
        const reqId = msg.reqId
        if (typeof reqId === "number") {
          const entry = this.pending.get(reqId)
          if (entry) {
            this.pending.delete(reqId)
            if (msg.ok === true) entry.resolve(msg)
            else entry.reject(new Error(`nn service error: ${String(msg.error)}`))
          }
        }
      })
      rl.on("close", () => {
        this.failAllPending(new Error("nn policy service stdout closed"))
      })
    })
    proc.on("exit", (code) => {
      this.failAllPending(new Error(`nn policy service exited (code ${code})`))
    })
    await readyPromise
  }

  private failAllPending(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  private request(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed || !this.proc) {
      return Promise.reject(new Error("nn policy service is closed"))
    }
    const reqId = this.nextReqId++
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject })
      this.proc!.stdin.write(`${JSON.stringify({ reqId, ...payload })}\n`, (err) => {
        if (err) {
          this.pending.delete(reqId)
          reject(err)
        }
      })
    })
  }

  async init(gameId: string, observer: 0 | 1, decks: [readonly number[], readonly number[]], policySeed = 0): Promise<void> {
    await this.request({ cmd: "init", gameId, observer, decks, policySeed })
  }

  async notify(gameId: string, state: unknown, mutation: unknown): Promise<void> {
    await this.request({ cmd: "notify", gameId, state, mutation })
  }

  async decide(gameId: string, rpcRequest: unknown, rpcId: number, opts?: { record?: boolean }): Promise<NnDecideResult> {
    const out = await this.request({
      cmd: "decide",
      gameId,
      rpc: { type: "rpc", id: rpcId, request: rpcRequest },
      ...(opts?.record === false ? { record: false } : {}),
    })
    return out as unknown as NnDecideResult
  }

  async closeSession(gameId: string): Promise<void> {
    if (this.closed) return
    await this.request({ cmd: "close", gameId }).catch(() => {})
  }

  async close(): Promise<void> {
    if (this.closed) return
    // shutdown 请求必须在 closed 置位前发出（request 会检查 closed）
    await this.request({ cmd: "shutdown" }).catch(() => {})
    this.closed = true
    const proc = this.proc
    this.proc = null
    if (proc) {
      const exited = new Promise<void>((r) => proc.once("exit", () => r()))
      const timeout = new Promise<void>((r) => setTimeout(r, 5_000))
      await Promise.race([exited, timeout])
      if (proc.exitCode === null) proc.kill("SIGKILL")
    }
    this.failAllPending(new Error("nn policy service closed"))
  }
}
