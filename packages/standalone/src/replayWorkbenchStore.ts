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

import type { StandaloneLogEntry } from "./replayDecisions";
import type { ReplaySidecarMeta } from "./replayLibraryCore";
import type { ReplayLandingStrategy } from "./replayTimeline";
import type { ReplayQueueItem } from "./replayWorkbenchApi";

export type ReviewTag = "" | "ok" | "suspect" | "bug";

export interface ReviewAnnotation {
  read?: boolean;
  starred?: boolean;
  tag?: ReviewTag;
  note?: string;
  updatedAt?: number;
}

export interface WorkbenchPrefs {
  spectating: boolean;
  viewingWho: 0 | 1;
  landingStrategy: ReplayLandingStrategy;
  stepDelayMs: number;
  leftPinned: boolean;
  rightPinned: boolean;
  leftWidth: number;
  rightWidth: number;
  autoAdvanceOnTag: boolean;
  autoNextOnPlayEnd: boolean;
  showIgnoredDirs: boolean;
  pinnedDirs: string[];
}

export const DEFAULT_WORKBENCH_PREFS: WorkbenchPrefs = {
  spectating: true,
  viewingWho: 1,
  landingStrategy: "start",
  stepDelayMs: 800,
  leftPinned: false,
  rightPinned: false,
  leftWidth: 340,
  rightWidth: 320,
  autoAdvanceOnTag: false,
  autoNextOnPlayEnd: true,
  showIgnoredDirs: false,
  pinnedDirs: [],
};

const PREFS_KEY = "dsh.gitcg.workbenchPrefs.v1";
const REVIEWS_KEY = "dsh.gitcg.workbenchReviews.v1";

export function loadWorkbenchPrefs(): WorkbenchPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_WORKBENCH_PREFS };
    const parsed = JSON.parse(raw) as Partial<WorkbenchPrefs>;
    const landing =
      parsed.landingStrategy === "start" ||
      parsed.landingStrategy === "firstAction" ||
      parsed.landingStrategy === "end" ||
      parsed.landingStrategy === "keepRound"
        ? parsed.landingStrategy
        : DEFAULT_WORKBENCH_PREFS.landingStrategy;
    return {
      spectating:
        typeof parsed.spectating === "boolean"
          ? parsed.spectating
          : DEFAULT_WORKBENCH_PREFS.spectating,
      viewingWho: parsed.viewingWho === 0 || parsed.viewingWho === 1 ? parsed.viewingWho : 1,
      landingStrategy: landing,
      stepDelayMs:
        typeof parsed.stepDelayMs === "number" &&
        Number.isFinite(parsed.stepDelayMs)
          ? Math.max(100, Math.min(5000, parsed.stepDelayMs))
          : DEFAULT_WORKBENCH_PREFS.stepDelayMs,
      leftPinned: Boolean(parsed.leftPinned),
      rightPinned: Boolean(parsed.rightPinned),
      leftWidth:
        typeof parsed.leftWidth === "number"
          ? Math.max(260, Math.min(540, parsed.leftWidth))
          : DEFAULT_WORKBENCH_PREFS.leftWidth,
      rightWidth:
        typeof parsed.rightWidth === "number"
          ? Math.max(260, Math.min(500, parsed.rightWidth))
          : DEFAULT_WORKBENCH_PREFS.rightWidth,
      autoAdvanceOnTag: Boolean(parsed.autoAdvanceOnTag),
      autoNextOnPlayEnd:
        typeof parsed.autoNextOnPlayEnd === "boolean"
          ? parsed.autoNextOnPlayEnd
          : DEFAULT_WORKBENCH_PREFS.autoNextOnPlayEnd,
      showIgnoredDirs: Boolean(parsed.showIgnoredDirs),
      pinnedDirs: Array.isArray(parsed.pinnedDirs)
        ? parsed.pinnedDirs.filter((d): d is string => typeof d === "string")
        : [],
    };
  } catch {
    return { ...DEFAULT_WORKBENCH_PREFS };
  }
}

export function saveWorkbenchPrefs(prefs: WorkbenchPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export function loadReviewAnnotations(): Record<string, ReviewAnnotation> {
  try {
    const raw = localStorage.getItem(REVIEWS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, ReviewAnnotation>;
  } catch {
    return {};
  }
}

export function saveReviewAnnotations(
  annotations: Record<string, ReviewAnnotation>,
): void {
  try {
    localStorage.setItem(REVIEWS_KEY, JSON.stringify(annotations));
  } catch {
    // ignore storage quota errors
  }
}

export interface WorkbenchUrlState {
  mode?: string;
  root?: string;
  dir?: string;
  file?: string;
  step?: number;
}

export function readWorkbenchUrlState(): WorkbenchUrlState {
  try {
    const params = new URLSearchParams(window.location.search);
    const stepRaw = params.get("step");
    const stepNum = stepRaw !== null ? Number(stepRaw) : undefined;
    return {
      mode: params.get("mode") ?? undefined,
      root: params.get("root") ?? undefined,
      dir: params.get("dir") ?? undefined,
      file: params.get("file") ?? undefined,
      step:
        stepNum !== undefined && Number.isFinite(stepNum) && stepNum >= 0
          ? Math.trunc(stepNum)
          : undefined,
    };
  } catch {
    return {};
  }
}

export function writeWorkbenchUrlState(next: WorkbenchUrlState): void {
  try {
    const url = new URL(window.location.href);
    const setOrDel = (key: string, val?: string | number) => {
      if (val === undefined || val === "") {
        url.searchParams.delete(key);
      } else {
        url.searchParams.set(key, String(val));
      }
    };
    setOrDel("mode", next.mode);
    setOrDel("root", next.root);
    setOrDel("dir", next.dir);
    setOrDel("file", next.file);
    setOrDel("step", next.step);
    window.history.replaceState(null, "", url.toString());
  } catch {
    // ignore history errors
  }
}

export interface ParsedReplayData {
  logs: StandaloneLogEntry[];
  labels?: Partial<Record<0 | 1, string>>;
  error?: string;
}

/** 固定容量的 LRU 缓存，避免大批量浏览时内存无界增长 */
export class ReplayLruCache {
  private readonly maxEntries: number;
  private readonly map = new Map<string, ParsedReplayData>();

  constructor(maxEntries = 24) {
    this.maxEntries = maxEntries;
  }

  get(key: string): ParsedReplayData | undefined {
    const hit = this.map.get(key);
    if (hit !== undefined) {
      this.map.delete(key);
      this.map.set(key, hit);
    }
    return hit;
  }

  set(key: string, value: ParsedReplayData): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportReviewsAsJson(
  items: readonly ReplayQueueItem[],
  annotations: Record<string, ReviewAnnotation>,
  metas: Record<string, ReplaySidecarMeta>,
): void {
  const records = items
    .map((item) => {
      const rev = annotations[item.path];
      if (!rev || (!rev.starred && !rev.tag && !rev.note?.trim())) {
        return null;
      }
      const meta = metas[item.path];
      return {
        path: item.path,
        starred: Boolean(rev.starred),
        tag: rev.tag || "",
        note: rev.note ?? "",
        read: Boolean(rev.read),
        result: meta?.result ?? null,
        rounds: meta?.rounds ?? null,
        seed: meta?.seed ?? null,
        fallbackCount: meta?.fallbackCount ?? null,
        updatedAt: rev.updatedAt ? new Date(rev.updatedAt).toISOString() : null,
      };
    })
    .filter(Boolean);

  triggerDownload(
    `replay-reviews-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify(records, null, 2),
    "application/json;charset=utf-8",
  );
}

function csvEscape(val: unknown): string {
  const str = val === null || val === undefined ? "" : String(val);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportReviewsAsCsv(
  items: readonly ReplayQueueItem[],
  annotations: Record<string, ReviewAnnotation>,
  metas: Record<string, ReplaySidecarMeta>,
): void {
  const header = [
    "path",
    "starred",
    "tag",
    "note",
    "result",
    "rounds",
    "seed",
    "fallbackCount",
    "read",
  ];
  const lines = [header.join(",")];
  for (const item of items) {
    const rev = annotations[item.path];
    if (!rev || (!rev.starred && !rev.tag && !rev.note?.trim())) {
      continue;
    }
    const meta = metas[item.path];
    lines.push(
      [
        item.path,
        rev.starred ? "1" : "0",
        rev.tag || "",
        rev.note ?? "",
        meta?.result ?? "",
        meta?.rounds ?? "",
        meta?.seed ?? "",
        meta?.fallbackCount ?? "",
        rev.read ? "1" : "0",
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  triggerDownload(
    `replay-reviews-${new Date().toISOString().slice(0, 10)}.csv`,
    "\uFEFF" + lines.join("\n"),
    "text/csv;charset=utf-8",
  );
}
