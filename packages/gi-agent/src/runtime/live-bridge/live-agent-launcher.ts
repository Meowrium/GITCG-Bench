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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * LiveAgentLauncher — Spawns and monitors the real-time MCP opponent backend
 * (`llm-agent`, `opencode`, or `external`) against a per-game LiveMcpBridge,
 * and parses per-game `p{who}_llm.jsonl` call/token/error metrics.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type LiveToolExposureMode = "direct-action" | "fragmented-decision"

export interface LiveLlmAgentBackendConfig {
  mode: "llm-agent"
  model: string
  apiBase?: string
  apiBaseEnv?: string
  apiKey?: string
  apiKeyEnv?: string
  systemPromptP0?: string
  systemPromptP1?: string
  temperature?: number
  maxRounds?: number
  maxToolCallsPerTurn?: number
  toolExposureMode?: LiveToolExposureMode
  sandboxDir?: string
  agentTimeoutMs?: number
}

export interface LiveOpencodeBackendConfig {
  mode: "opencode"
  agentP0?: string
  agentP1?: string
  prompt?: string
  opencodeConfigP0?: string
  opencodeConfigP1?: string
  model?: string
  toolExposureMode?: LiveToolExposureMode
  opencodeBin?: string
  agentTimeoutMs?: number
}

export interface LiveExternalBackendConfig {
  mode: "external"
  agentTimeoutMs?: number
}

export type LiveOpponentBackendConfig =
  | LiveLlmAgentBackendConfig
  | LiveOpencodeBackendConfig
  | LiveExternalBackendConfig

export interface LiveLlmJsonlMetrics {
  llmCalls: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens: number
  reasoningTokens: number
  toolCalls: number
  toolErrors: number
  autoRemediations: number
  totalLlmLatencyMs: number
  hasUsage: boolean
}

export interface LaunchLiveAgentOptions {
  liveSide: 0 | 1
  bridgeUrl: string
  gameDir: string
  config: LiveOpponentBackendConfig
  repoRoot?: string
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

export interface LaunchedLiveAgent {
  mode: LiveOpponentBackendConfig["mode"]
  pid: number | null
  logPath: string | null
  exitPromise: Promise<number | null>
  finishAfterGameOver: (graceMs?: number) => Promise<number | null>
  forceStop: () => Promise<void>
}

export function resolveMonorepoRoot(fromUrl: string = import.meta.url): string {
  let current = dirname(fileURLToPath(fromUrl))
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(current, "pnpm-workspace.yaml"))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(process.cwd())
}

export function emptyLiveLlmJsonlMetrics(): LiveLlmJsonlMetrics {
  return {
    llmCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    toolCalls: 0,
    toolErrors: 0,
    autoRemediations: 0,
    totalLlmLatencyMs: 0,
    hasUsage: false,
  }
}

function asFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

export function parseLiveLlmJsonlMetrics(
  jsonlContentOrPath: string,
  opts?: { isContent?: boolean },
): LiveLlmJsonlMetrics {
  const metrics = emptyLiveLlmJsonlMetrics()
  let content: string
  if (opts?.isContent) {
    content = jsonlContentOrPath
  } else {
    if (!existsSync(jsonlContentOrPath)) return metrics
    content = readFileSync(jsonlContentOrPath, "utf-8")
  }

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const type = entry.type
    if (type === "llm_response") {
      metrics.llmCalls += 1
      metrics.totalLlmLatencyMs += asFiniteNumber(entry.elapsed_ms)
      const usage = entry.usage && typeof entry.usage === "object"
        ? (entry.usage as Record<string, unknown>)
        : null
      if (usage) {
        metrics.hasUsage = true
        const prompt = asFiniteNumber(usage.prompt_tokens)
        const completion = asFiniteNumber(usage.completion_tokens)
        const total = asFiniteNumber(usage.total_tokens) || (prompt + completion)
        const promptDetails = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === "object"
          ? (usage.prompt_tokens_details as Record<string, unknown>)
          : null
        const completionDetails = usage.completion_tokens_details && typeof usage.completion_tokens_details === "object"
          ? (usage.completion_tokens_details as Record<string, unknown>)
          : null
        const cached = asFiniteNumber(promptDetails?.cached_tokens ?? usage.cached_tokens)
        const reasoning = asFiniteNumber(completionDetails?.reasoning_tokens ?? usage.reasoning_tokens)

        metrics.promptTokens += prompt
        metrics.completionTokens += completion
        metrics.totalTokens += total
        metrics.cachedTokens += cached
        metrics.reasoningTokens += reasoning
      }
    } else if (type === "tool_result") {
      metrics.toolCalls += 1
      if (entry.is_error === true) {
        metrics.toolErrors += 1
      }
    } else if (type === "tool_error") {
      metrics.toolCalls += 1
      metrics.toolErrors += 1
    } else if (type === "auto_remediate") {
      metrics.autoRemediations += 1
    }
  }

  return metrics
}

function setCliFlag(command: string[], flag: string, value: string): string[] {
  const next = [...command]
  const idx = next.indexOf(flag)
  if (idx !== -1 && idx + 1 < next.length) {
    next[idx + 1] = value
    return next
  }
  next.push(flag, value)
  return next
}

export function buildOpencodePerGameConfig(
  templateJson: Record<string, unknown>,
  opts: {
    liveSide: 0 | 1
    bridgeUrl: string
    toolExposureMode?: LiveToolExposureMode
    model?: string
  },
): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(templateJson)) as Record<string, unknown>
  if (opts.model) {
    cloned.model = opts.model
  }
  const serverKey = `genius-invokation-p${opts.liveSide}`
  const mode = opts.toolExposureMode ?? "direct-action"
  const mcpRecord = cloned.mcp && typeof cloned.mcp === "object"
    ? (cloned.mcp as Record<string, unknown>)
    : {}
  cloned.mcp = mcpRecord

  const existingServer = mcpRecord[serverKey] && typeof mcpRecord[serverKey] === "object"
    ? (mcpRecord[serverKey] as Record<string, unknown>)
    : {}
  const baseCommand = Array.isArray(existingServer.command)
    ? existingServer.command.map((part) => String(part))
    : ["pnpm", "exec", "tsx", "packages/mcp/standalone-mcp.ts"]
  let patchedCommand = setCliFlag(baseCommand, "--who", String(opts.liveSide))
  patchedCommand = setCliFlag(patchedCommand, "--url", opts.bridgeUrl)
  patchedCommand = setCliFlag(patchedCommand, "--tool-exposure-mode", mode)

  const envRecord = existingServer.environment && typeof existingServer.environment === "object"
    ? { ...(existingServer.environment as Record<string, unknown>) }
    : {}
  envRecord.MCP_TOOL_EXPOSURE_MODE = mode

  mcpRecord[serverKey] = {
    ...existingServer,
    command: patchedCommand,
    environment: envRecord,
    enabled: true,
  }
  return cloned
}

function killProcessTree(proc: ChildProcess): void {
  if (proc.pid === undefined || proc.killed) return
  try {
    proc.kill("SIGTERM")
  } catch {
    // ignore
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
      killer.unref()
    } catch {
      // ignore
    }
  }
}

function attachProcessMonitor(
  proc: ChildProcess,
  mode: LiveOpponentBackendConfig["mode"],
  logPath: string,
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void,
): LaunchedLiveAgent {
  let intentionalStop = false
  let settled = false

  const exitPromise = new Promise<number | null>((resolveExit) => {
    proc.once("exit", (code, signal) => {
      settled = true
      if (!intentionalStop && code !== 0) {
        onUnexpectedExit?.(code, signal)
      }
      resolveExit(code)
    })
    proc.once("error", () => {
      settled = true
      if (!intentionalStop) {
        onUnexpectedExit?.(1, null)
      }
      resolveExit(1)
    })
  })

  return {
    mode,
    pid: proc.pid ?? null,
    logPath,
    exitPromise,
    async finishAfterGameOver(graceMs: number = 15_000): Promise<number | null> {
      intentionalStop = true
      if (settled) return exitPromise
      const winner = await Promise.race([
        exitPromise.then((code) => ({ kind: "exited" as const, code })),
        new Promise<{ kind: "timeout" }>((r) => setTimeout(() => r({ kind: "timeout" }), graceMs)),
      ])
      if (winner.kind === "exited") return winner.code
      killProcessTree(proc)
      await Promise.race([
        exitPromise,
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ])
      if (!settled) {
        try {
          proc.kill("SIGKILL")
        } catch {
          // ignore
        }
      }
      return null
    },
    async forceStop(): Promise<void> {
      intentionalStop = true
      if (settled) return
      killProcessTree(proc)
      await Promise.race([
        exitPromise,
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ])
      if (!settled) {
        try {
          proc.kill("SIGKILL")
        } catch {
          // ignore
        }
      }
    },
  }
}

export function launchLiveAgentProcess(opts: LaunchLiveAgentOptions): LaunchedLiveAgent {
  const { liveSide, bridgeUrl, gameDir, config, onUnexpectedExit } = opts
  const repoRoot = opts.repoRoot ?? resolveMonorepoRoot()

  if (config.mode === "external") {
    let resolveStop!: () => void
    const exitPromise = new Promise<number | null>((resolveExit) => {
      resolveStop = () => resolveExit(0)
    })
    return {
      mode: "external",
      pid: null,
      logPath: null,
      exitPromise,
      async finishAfterGameOver(): Promise<number | null> {
        resolveStop()
        return 0
      },
      async forceStop(): Promise<void> {
        resolveStop()
      },
    }
  }

  mkdirSync(gameDir, { recursive: true })

  if (config.mode === "llm-agent") {
    const apiBase = config.apiBase
      ?? process.env[config.apiBaseEnv ?? "OPENAI_API_BASE"]
      ?? process.env.OPENAI_BASE_URL
      ?? ""
    const apiKey = config.apiKey
      ?? process.env[config.apiKeyEnv ?? "OPENAI_API_KEY"]
      ?? ""
    if (!apiBase || !apiKey) {
      throw new Error(
        `llm-agent backend requires API base & key (set ${config.apiBaseEnv ?? "OPENAI_API_BASE"} and ${config.apiKeyEnv ?? "OPENAI_API_KEY"} or provide apiBase/apiKey in config)`,
      )
    }

    const defaultPrompt = liveSide === 0
      ? ".opencode/prompts/p0-start.md"
      : ".opencode/prompts/p1-start.md"
    const promptPath = resolve(
      repoRoot,
      liveSide === 0 ? (config.systemPromptP0 ?? defaultPrompt) : (config.systemPromptP1 ?? defaultPrompt),
    )

    const args = [
      "exec", "gnx",
      "packages/mcp/src/headless/llm-agent.ts",
      "--url", bridgeUrl,
      "--who", String(liveSide),
      "--model", config.model,
      "--api-base", apiBase,
      "--api-key", apiKey,
      "--log-dir", gameDir,
      "--tool-exposure-mode", config.toolExposureMode ?? "direct-action",
      "--temperature", String(config.temperature ?? 0.2),
    ]
    if (existsSync(promptPath)) {
      args.push("--system-prompt", promptPath)
    }
    if (config.maxRounds !== undefined) {
      args.push("--max-rounds", String(config.maxRounds))
    }
    if (config.maxToolCallsPerTurn !== undefined) {
      args.push("--max-tool-calls-per-turn", String(config.maxToolCallsPerTurn))
    }
    if (config.sandboxDir) {
      args.push("--sandbox-dir", resolve(repoRoot, config.sandboxDir))
    }

    const logPath = join(gameDir, `live_agent_p${liveSide}.log`)
    const logStream = createWriteStream(logPath, { flags: "a" })
    const proc = spawn("pnpm", args, {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true,
    })
    proc.stdin?.end()
    proc.stdout?.pipe(logStream)
    proc.stderr?.pipe(logStream)
    proc.once("close", () => logStream.end())

    return attachProcessMonitor(proc, "llm-agent", logPath, onUnexpectedExit)
  }

  // mode === "opencode"
  const templateRel = liveSide === 0
    ? (config.opencodeConfigP0 ?? ".opencode/opencode-p0-agent.json")
    : (config.opencodeConfigP1 ?? ".opencode/opencode-p1-agent.json")
  const templateAbs = resolve(repoRoot, templateRel)
  const templateJson = existsSync(templateAbs)
    ? (JSON.parse(readFileSync(templateAbs, "utf-8")) as Record<string, unknown>)
    : {}
  const patchedConfig = buildOpencodePerGameConfig(templateJson, {
    liveSide,
    bridgeUrl,
    toolExposureMode: config.toolExposureMode,
    model: config.model,
  })
  const perGameConfigPath = join(gameDir, `opencode-live-p${liveSide}.json`)
  writeFileSync(perGameConfigPath, `${JSON.stringify(patchedConfig, null, 2)}\n`, "utf-8")

  const agentName = liveSide === 0
    ? (config.agentP0 ?? "gi-tcg-p0")
    : (config.agentP1 ?? "gi-tcg-p1")
  const prompt = config.prompt ?? "开始对局"
  const opencodeBin = config.opencodeBin ?? "opencode"

  const logPath = join(gameDir, `live_opencode_p${liveSide}.log`)
  const logStream = createWriteStream(logPath, { flags: "a" })
  const proc = spawn(opencodeBin, ["--agent", agentName, "--prompt", prompt], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENCODE_CONFIG: perGameConfigPath,
    },
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32",
    windowsHide: true,
  })
  proc.stdin?.end()
  proc.stdout?.pipe(logStream)
  proc.stderr?.pipe(logStream)
  proc.once("close", () => logStream.end())

  return attachProcessMonitor(proc, "opencode", logPath, onUnexpectedExit)
}
