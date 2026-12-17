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
 * 纯函数与共享类型：供 Node 侧 Vite 回放索引插件和浏览器端工作台共用，
 * 严禁引入任何 `node:*` 模块或 DOM API。
 */

export interface ReplayRootInfo {
  id: string;
  label: string;
  available: boolean;
}

export interface TreeDirEntry {
  /** 目录名（经过单链折叠后可能是多段，例如 `out/v3-me-mental/g0/candidates`） */
  name: string;
  /** 相对于 root 的路径（使用 `/` 分隔） */
  path: string;
  /** 折叠前的直接目录名 */
  rawName: string;
  mtimeMs: number;
  ignored: boolean;
  /** 该目录节点自身是否直接包含回放文件 */
  hasDirectReplay: boolean;
  /** 该目录节点下是否还有子目录 */
  hasChildren: boolean;
  /** 是否被单链折叠过 */
  compacted: boolean;
}

export interface TreeListingResponse {
  root: string;
  dir: string;
  directReplays: number;
  entries: TreeDirEntry[];
}

export interface ScannedReplayItem {
  /** 相对于 root 的路径（使用 `/` 分隔） */
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  hasSidecarTrace: boolean;
  /** 同目录存在多侧 trace 时的标记 */
  hasSide1Trace: boolean;
}

export interface ScanReplaysResponse {
  root: string;
  dir: string;
  items: ScannedReplayItem[];
  truncated: boolean;
  totalFound: number;
}

export interface MethodDecisionStats {
  total: number;
  ruleMatched: number;
  fallback: number;
}

export interface RuleStatEntry {
  rule: string;
  count: number;
}

export interface ReplaySidecarMeta {
  result?: "win" | "loss" | "draw" | "unfinished" | string;
  rounds?: number;
  seed?: number;
  planId?: string;
  executedPlanId?: string;
  executedLayer?: string;
  opponentPolicy?: string;
  side?: 0 | 1;
  coverage?: number;
  totalDecisions?: number;
  fallbackCount?: number;
  actionFallbackRate?: number;
  perMethod?: Record<string, MethodDecisionStats>;
}

export interface TraceFallbackEntry {
  round?: number;
  method?: string;
  reason?: string;
  chosenLabel?: string;
  phase?: string;
}

export interface PlanTraceSideDetail {
  meta: ReplaySidecarMeta;
  topRuleHits: RuleStatEntry[];
  topRuleMisses: RuleStatEntry[];
  fallbacks: TraceFallbackEntry[];
}

export interface PlanTraceDetailResponse {
  side0: PlanTraceSideDetail | null;
  side1: PlanTraceSideDetail | null;
}

/** 默认折叠/跳过的纯产物或非回放目录名 */
export const NON_REPLAY_DIR_NAMES = new Set<string>([
  ".git",
  "node_modules",
  "_viewer",
  "_viewer-dev",
  ".gi-agent",
  "manifests",
  "policies",
  "refs",
  "budget",
  "assets",
  "tools",
  "configs",
]);

const EXACT_NON_REPLAY_NAMES = new Set<string>([
  "deck-labels.json",
  "replay-manifest.json",
  "manifest.json",
  "result-summary.json",
  "seed-pools.json",
  "training-summary.json",
  "metric-set.json",
  "model-catalog.json",
  "preregistration.json",
  "receipt.json",
  "authorization.json",
  "comparison.json",
  "heldout-preflight.json",
  "final-analysis.json",
  "postfreeze-trajectory.json",
  "ledger.json",
  "batch-readings.json",
  "evidence.json",
  "names.json",
  "pattern-stats.json",
  "script-ledger.json",
  "share-id.json",
  "capacity-estimate.json",
  "formal-config-audit.json",
  "formal-offline-acceptance.json",
  "formal-plan.json",
  "summary.json",
  "config.json",
  "meta.json",
  "index.json",
]);

/** 快速判断文件名是否明确不是对局状态日志 */
export function isLikelyNonReplayJsonName(filename: string): boolean {
  const lower = filename.toLowerCase();
  if (!lower.endsWith(".json")) {
    return true;
  }
  if (EXACT_NON_REPLAY_NAMES.has(lower)) {
    return true;
  }
  if (
    lower.startsWith("plan_trace") ||
    lower.startsWith("plan_boundary_snapshots") ||
    lower.startsWith("plan.side") ||
    lower.startsWith("plan-") ||
    lower.startsWith("artifact-audit") ||
    lower.startsWith("checkpoint-") ||
    lower.startsWith("preflight.") ||
    lower.startsWith("execution.") ||
    lower.startsWith("config-change-") ||
    lower.startsWith("recovery-") ||
    lower.startsWith("freeze-") ||
    lower.startsWith("handoff-") ||
    lower.startsWith("formal-") ||
    lower.startsWith("candidate") ||
    lower.startsWith("proposal") ||
    lower.startsWith("rating")
  ) {
    return true;
  }
  if (
    lower.endsWith(".replay-report.json") ||
    lower.endsWith(".reflection.json") ||
    lower.endsWith(".summary.json") ||
    lower.endsWith(".stats.json")
  ) {
    return true;
  }
  return false;
}

/** 明确命中对局日志命名规则，无需再做文件头嗅探 */
export function isKnownReplayJsonName(filename: string): boolean {
  const lower = filename.toLowerCase();
  return (
    lower === "game_state_log.json" ||
    lower.includes("game_state_log") ||
    lower.includes("gamelog")
  );
}

/**
 * 嗅探 JSON 文件前 512 字节是否像 `serializeGameStateLog` 的输出格式：
 * 顶层对象中通常依次出现 `"v"` 与 `"store"` / `"log"`。
 */
export function sniffReplayHeader(prefix: string): boolean {
  const trimmed = prefix.trimStart();
  if (!trimmed.startsWith("{")) {
    return false;
  }
  return (
    /"v"\s*:/.test(trimmed) &&
    (/"store"\s*:/.test(trimmed) || /"log"\s*:/.test(trimmed))
  );
}

/**
 * 校验并规范化相对路径，拒绝绝对路径和 `..` 穿越。
 * 返回使用 `/` 分隔的规范相对路径（根目录返回 `""`），非法路径返回 `null`。
 */
export function normalizeSafeRelativePath(relPath: string): string | null {
  const raw = relPath.replace(/\\/g, "/").trim();
  if (raw === "" || raw === ".") {
    return "";
  }
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw) || raw.includes("\0")) {
    return null;
  }
  const parts = raw.split("/").filter((seg) => seg !== "" && seg !== ".");
  for (const part of parts) {
    if (part === "..") {
      return null;
    }
  }
  return parts.join("/");
}

/**
 * 缩写 24+ 位十六进制 hash 片段（如 64 位 candidate 目录或 `4356a324bbec50d9-pub-a`）。
 */
export function shortenHashSegment(segment: string): string {
  if (/^[0-9a-f]{24,}$/i.test(segment)) {
    return `${segment.slice(0, 8)}…`;
  }
  const match = /^([0-9a-f]{16,})(-.+)$/i.exec(segment);
  if (match !== null) {
    return `${match[1].slice(0, 8)}…${match[2]}`;
  }
  return segment;
}

/**
 * 把完整相对路径格式化为适合队列卡片展示的紧凑短路径：
 * 去掉当前作用域前缀，去掉末尾冗余的 `/game_state_log.json`，并缩写长 hash 段。
 */
export function formatCompactDisplayPath(
  relPath: string,
  scopeDir = "",
): string {
  let trimmed = relPath.replace(/\\/g, "/");
  const cleanScope = scopeDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleanScope !== "" && trimmed.startsWith(`${cleanScope}/`)) {
    trimmed = trimmed.slice(cleanScope.length + 1);
  }
  if (trimmed.endsWith("/game_state_log.json")) {
    trimmed = trimmed.slice(0, -"/game_state_log.json".length);
  }
  const segments = trimmed.split("/").filter(Boolean).map(shortenHashSegment);
  return segments.length > 0 ? segments.join(" / ") : relPath;
}

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function compareNaturalPaths(a: string, b: string): number {
  return naturalCollator.compare(a, b);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function topRuleEntries(raw: unknown, limit = 12): RuleStatEntry[] {
  const rec = asRecord(raw);
  if (rec === null) {
    return [];
  }
  const entries: RuleStatEntry[] = [];
  for (const [rule, val] of Object.entries(rec)) {
    const count = asNumber(val);
    if (count !== undefined && count > 0) {
      entries.push({ rule, count });
    }
  }
  entries.sort((a, b) => b.count - a.count);
  return entries.slice(0, limit);
}

/** 安全解析 `plan_trace.json` 的核心摘要，容忍缺省或非标准结构。 */
export function parsePlanTraceSummary(raw: unknown): ReplaySidecarMeta | null {
  const root = asRecord(raw);
  if (root === null) {
    return null;
  }
  const summary = asRecord(root.summary);
  const decisionCounts = summary ? asRecord(summary.decisionCounts) : null;
  const perMethodRaw = summary ? asRecord(summary.perMethod) : null;

  let perMethod: Record<string, MethodDecisionStats> | undefined;
  if (perMethodRaw !== null) {
    perMethod = {};
    for (const [method, val] of Object.entries(perMethodRaw)) {
      const mRec = asRecord(val);
      if (mRec === null) continue;
      const total = asNumber(mRec.total) ?? 0;
      const ruleMatched = asNumber(mRec.ruleMatched) ?? 0;
      const fallback = asNumber(mRec.fallback) ?? 0;
      perMethod[method] = { total, ruleMatched, fallback };
    }
  }

  const sideRaw = root.side;
  const side = sideRaw === 0 || sideRaw === 1 ? sideRaw : undefined;

  return {
    result: summary ? asString(summary.result) : undefined,
    rounds: summary ? asNumber(summary.rounds) : undefined,
    seed: asNumber(root.seed),
    planId: asString(root.planId),
    executedPlanId: asString(root.executedPlanId),
    executedLayer: asString(root.executedLayer),
    opponentPolicy: asString(root.opponentPolicy),
    side,
    coverage: summary ? asNumber(summary.coverage) : undefined,
    totalDecisions: decisionCounts
      ? asNumber(decisionCounts.total)
      : undefined,
    fallbackCount: decisionCounts
      ? asNumber(decisionCounts.fallback)
      : undefined,
    actionFallbackRate: summary
      ? asNumber(summary.actionFallbackRate)
      : undefined,
    perMethod,
  };
}

/** 解析 `plan_trace.json` 的完整侧栏详情（摘要 + 规则命中/Miss + Fallback 列表）。 */
export function parsePlanTraceDetail(
  raw: unknown,
  fallbackLimit = 50,
): PlanTraceSideDetail | null {
  const meta = parsePlanTraceSummary(raw);
  if (meta === null) {
    return null;
  }
  const root = asRecord(raw)!;
  const summary = asRecord(root.summary);
  const topRuleHits = summary ? topRuleEntries(summary.perRuleHits) : [];
  const topRuleMisses = summary ? topRuleEntries(summary.perRuleThenMiss) : [];

  const fallbacks: TraceFallbackEntry[] = [];
  if (Array.isArray(root.entries)) {
    for (const item of root.entries) {
      if (fallbacks.length >= fallbackLimit) {
        break;
      }
      const entry = asRecord(item);
      if (entry === null) continue;
      const isFallback =
        entry.fallback === true ||
        entry.matchedRule === null ||
        entry.source === "fallback" ||
        entry.outcome === "fallback";
      if (!isFallback) continue;
      fallbacks.push({
        round: asNumber(entry.round) ?? asNumber(entry.roundNumber),
        method: asString(entry.method),
        phase: asString(entry.phase),
        reason: asString(entry.fallbackReason) ?? asString(entry.reason),
        chosenLabel:
          asString(entry.chosenLabel) ??
          asString(entry.actionLabel) ??
          asString(entry.label),
      });
    }
  }

  return {
    meta,
    topRuleHits,
    topRuleMisses,
    fallbacks,
  };
}
