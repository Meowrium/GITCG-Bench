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

import {
  NON_REPLAY_DIR_NAMES,
  compareNaturalPaths,
  isKnownReplayJsonName,
  isLikelyNonReplayJsonName,
  parsePlanTraceDetail,
  parsePlanTraceSummary,
  sniffReplayHeader,
  type PlanTraceDetailResponse,
  type ReplayRootInfo,
  type ReplaySidecarMeta,
  type ScanReplaysResponse,
  type TreeDirEntry,
  type TreeListingResponse,
} from "./replayLibraryCore";

export interface ReplayQueueItem {
  id: string;
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  hasSidecarTrace: boolean;
  hasSide1Trace: boolean;
  source?: File;
}

export interface BrowserFolderBundle {
  rootLabel: string;
  items: ReplayQueueItem[];
  traceFiles: Map<string, { side0?: File; side1?: File }>;
  skippedNoiseCount: number;
}

function dirOf(relPath: string): string {
  const cut = relPath.lastIndexOf("/");
  return cut < 0 ? "" : relPath.slice(0, cut);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) {
        message = body.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new Error(message);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error("Non-JSON response from replay API");
  }
  return (await res.json()) as T;
}

export async function probeLocalReplayLibrary(): Promise<
  ReplayRootInfo[] | null
> {
  try {
    const data = await fetchJson<{ available?: boolean; roots?: ReplayRootInfo[] }>(
      "/api/replays/roots",
    );
    if (!data?.available || !Array.isArray(data.roots)) {
      return null;
    }
    return data.roots;
  } catch {
    return null;
  }
}

export async function fetchReplayTree(params: {
  root: string;
  dir: string;
  showIgnored?: boolean;
  compact?: boolean;
}): Promise<TreeListingResponse> {
  const query = new URLSearchParams({
    root: params.root,
    dir: params.dir,
    showIgnored: params.showIgnored ? "1" : "0",
    compact: params.compact === false ? "0" : "1",
  });
  return fetchJson<TreeListingResponse>(`/api/replays/tree?${query}`);
}

export async function scanReplayFolder(params: {
  root: string;
  dir: string;
  limit?: number;
  refresh?: boolean;
}): Promise<ScanReplaysResponse> {
  const query = new URLSearchParams({
    root: params.root,
    dir: params.dir,
    limit: String(params.limit ?? 5000),
    refresh: params.refresh ? "1" : "0",
  });
  return fetchJson<ScanReplaysResponse>(`/api/replays/scan?${query}`);
}

export async function fetchReplayMetaBatch(
  root: string,
  paths: string[],
): Promise<Record<string, ReplaySidecarMeta>> {
  if (paths.length === 0) {
    return {};
  }
  const data = await fetchJson<{ metas: Record<string, ReplaySidecarMeta> }>(
    "/api/replays/meta",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, paths }),
    },
  );
  return data.metas ?? {};
}

export async function fetchReplayFileJson(
  root: string,
  relPath: string,
): Promise<unknown> {
  const query = new URLSearchParams({ root, path: relPath });
  return fetchJson<unknown>(`/api/replays/file?${query}`);
}

export async function fetchReplayTraceDetail(
  root: string,
  relPath: string,
): Promise<PlanTraceDetailResponse> {
  const query = new URLSearchParams({ root, path: relPath });
  return fetchJson<PlanTraceDetailResponse>(`/api/replays/trace?${query}`);
}

/** 浏览器端从文件头嗅探是否为有效对局日志 */
async function sniffBrowserFileHeader(file: File): Promise<boolean> {
  try {
    const slice = file.slice(0, 512);
    const text = await slice.text();
    return sniffReplayHeader(text);
  } catch {
    return false;
  }
}

/**
 * 浏览器端选择文件夹（自动过滤 80% 噪音 JSON，并关联同目录的 `plan_trace*.json`）。
 */
export function pickBrowserFolderReplays(): Promise<BrowserFolderBundle | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json";
    input.multiple = true;
    (
      input as HTMLInputElement & { webkitdirectory?: boolean }
    ).webkitdirectory = true;

    input.onchange = async (e) => {
      const fileList = (e.target as HTMLInputElement)?.files;
      if (!fileList || fileList.length === 0) {
        resolve(null);
        return;
      }

      const traceFiles = new Map<string, { side0?: File; side1?: File }>();
      const candidateFiles: Array<{ file: File; path: string }> = [];
      let rootLabel = "已选文件夹";
      let skippedNoiseCount = 0;

      for (let i = 0; i < fileList.length; i++) {
        const file = fileList.item(i);
        if (!file) continue;
        const rawPath =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
          file.name;
        const normalized = rawPath.replace(/\\/g, "/");
        const firstSlash = normalized.indexOf("/");
        if (firstSlash > 0 && rootLabel === "已选文件夹") {
          rootLabel = normalized.slice(0, firstSlash);
        }
        const lowerName = file.name.toLowerCase();
        if (!lowerName.endsWith(".json")) {
          continue;
        }
        const dir = dirOf(normalized);
        if (lowerName === "plan_trace.json") {
          const rec = traceFiles.get(dir) ?? {};
          rec.side0 = file;
          traceFiles.set(dir, rec);
          skippedNoiseCount++;
          continue;
        }
        if (lowerName === "plan_trace.side1.json") {
          const rec = traceFiles.get(dir) ?? {};
          rec.side1 = file;
          traceFiles.set(dir, rec);
          skippedNoiseCount++;
          continue;
        }
        if (isLikelyNonReplayJsonName(file.name)) {
          skippedNoiseCount++;
          continue;
        }
        candidateFiles.push({ file, path: normalized });
      }

      const items: ReplayQueueItem[] = [];
      for (const { file, path } of candidateFiles) {
        if (!isKnownReplayJsonName(file.name)) {
          const looksLikeReplay = await sniffBrowserFileHeader(file);
          if (!looksLikeReplay) {
            skippedNoiseCount++;
            continue;
          }
        }
        const traces = traceFiles.get(dirOf(path));
        items.push({
          id: `${path}|${file.size}|${file.lastModified}`,
          path,
          name: file.name,
          size: file.size,
          mtimeMs: file.lastModified,
          hasSidecarTrace: Boolean(traces?.side0),
          hasSide1Trace: Boolean(traces?.side1),
          source: file,
        });
      }

      items.sort((a, b) => compareNaturalPaths(a.path, b.path));
      if (items.length === 0) {
        alert(
          `未找到有效的对局状态日志（已过滤 ${skippedNoiseCount} 个非回放 JSON 文件）。`,
        );
        resolve(null);
        return;
      }

      resolve({ rootLabel, items, traceFiles, skippedNoiseCount });
    };

    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** 为浏览器端导出的目录包构建虚拟单层目录树（与服务端 `/api/replays/tree` 结构一致）。 */
export function buildVirtualTreeListing(
  items: readonly ReplayQueueItem[],
  dir: string,
): TreeListingResponse {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  const prefix = cleanDir === "" ? "" : `${cleanDir}/`;
  let directReplays = 0;
  const childMap = new Map<
    string,
    {
      path: string;
      mtimeMs: number;
      hasDirectReplay: boolean;
      hasChildren: boolean;
    }
  >();

  for (const item of items) {
    if (prefix !== "" && !item.path.startsWith(prefix)) {
      continue;
    }
    const rest = prefix === "" ? item.path : item.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      directReplays++;
      continue;
    }
    const childName = rest.slice(0, slash);
    const afterChild = rest.slice(slash + 1);
    const childPath = prefix === "" ? childName : `${prefix}${childName}`;
    const existing = childMap.get(childName) ?? {
      path: childPath,
      mtimeMs: item.mtimeMs,
      hasDirectReplay: false,
      hasChildren: false,
    };
    existing.mtimeMs = Math.max(existing.mtimeMs, item.mtimeMs);
    if (afterChild.includes("/")) {
      existing.hasChildren = true;
    } else {
      existing.hasDirectReplay = true;
    }
    childMap.set(childName, existing);
  }

  const entries: TreeDirEntry[] = [...childMap.entries()]
    .map(([name, info]) => ({
      name,
      rawName: name,
      path: info.path,
      mtimeMs: info.mtimeMs,
      ignored: NON_REPLAY_DIR_NAMES.has(name),
      hasDirectReplay: info.hasDirectReplay,
      hasChildren: info.hasChildren,
      compacted: false,
    }))
    .sort((a, b) => compareNaturalPaths(a.name, b.name));

  return {
    root: "browser",
    dir: cleanDir,
    directReplays,
    entries,
  };
}

export async function readBrowserSidecarMetas(
  bundle: BrowserFolderBundle,
  paths: string[],
): Promise<Record<string, ReplaySidecarMeta>> {
  const metas: Record<string, ReplaySidecarMeta> = {};
  await Promise.all(
    paths.map(async (relPath) => {
      const rec = bundle.traceFiles.get(dirOf(relPath));
      const file = rec?.side0 ?? rec?.side1;
      if (!file || file.size > 8 * 1024 * 1024) return;
      try {
        const meta = parsePlanTraceSummary(JSON.parse(await file.text()));
        if (meta !== null) {
          metas[relPath] = meta;
        }
      } catch {
        // ignore parse errors
      }
    }),
  );
  return metas;
}

export async function readBrowserTraceDetail(
  bundle: BrowserFolderBundle,
  relPath: string,
): Promise<PlanTraceDetailResponse> {
  const rec = bundle.traceFiles.get(dirOf(relPath));
  if (!rec) {
    return { side0: null, side1: null };
  }
  const parseFile = async (f?: File) => {
    if (!f || f.size > 16 * 1024 * 1024) return null;
    try {
      return parsePlanTraceDetail(JSON.parse(await f.text()));
    } catch {
      return null;
    }
  };
  const [side0, side1] = await Promise.all([
    parseFile(rec.side0),
    parseFile(rec.side1),
  ]);
  return { side0, side1 };
}
