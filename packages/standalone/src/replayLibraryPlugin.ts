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

import { createReadStream, type Dirent } from "node:fs";
import { access, open, readdir, readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import {
  NON_REPLAY_DIR_NAMES,
  compareNaturalPaths,
  isKnownReplayJsonName,
  isLikelyNonReplayJsonName,
  normalizeSafeRelativePath,
  parsePlanTraceDetail,
  parsePlanTraceSummary,
  sniffReplayHeader,
  type PlanTraceDetailResponse,
  type ReplayRootInfo,
  type ReplaySidecarMeta,
  type ScanReplaysResponse,
  type ScannedReplayItem,
  type TreeDirEntry,
  type TreeListingResponse,
} from "./replayLibraryCore";

interface ResolvedRoot {
  id: string;
  label: string;
  absPath: string;
}

interface CachedScan {
  expiresAt: number;
  response: ScanReplaysResponse;
}

interface CachedTree {
  expiresAt: number;
  response: TreeListingResponse;
}

interface CachedMeta {
  mtimeMs: number;
  meta: ReplaySidecarMeta | null;
}

const SCAN_CACHE_TTL_MS = 30_000;
const TREE_CACHE_TTL_MS = 30_000;
const SCAN_CONCURRENCY = 16;
const MAX_SCAN_LIMIT = 10_000;
const DEFAULT_SCAN_LIMIT = 5_000;
const MAX_META_BATCH = 60;
const MAX_META_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TRACE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_COMPACT_DEPTH = 6;
const SNIFF_BYTES = 512;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw === "") {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function resolveSafeInRoot(
  rootAbs: string,
  relPath: string,
): { normalized: string; absPath: string } | null {
  const normalized = normalizeSafeRelativePath(relPath);
  if (normalized === null) {
    return null;
  }
  const absPath = normalized === "" ? rootAbs : resolve(rootAbs, normalized);
  if (absPath !== rootAbs && !absPath.startsWith(rootAbs + sep)) {
    return null;
  }
  return { normalized, absPath };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function sniffFileHeader(absPath: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(absPath, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, SNIFF_BYTES, 0);
    if (bytesRead <= 0) {
      return false;
    }
    return sniffReplayHeader(buf.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function buildRoots(standaloneDir: string): ResolvedRoot[] {
  const roots: ResolvedRoot[] = [];
  const seen = new Set<string>();
  const addRoot = (id: string, label: string, rawPath: string) => {
    const absPath = resolve(rawPath);
    const key = process.platform === "win32" ? absPath.toLowerCase() : absPath;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ id, label, absPath });
  };

  addRoot(
    "gi-agent-output",
    "gi-agent/output",
    resolve(standaloneDir, "..", "gi-agent", "output"),
  );

  const extraRaw = process.env.REPLAY_ROOTS ?? "";
  if (extraRaw.trim() !== "") {
    const extras = extraRaw
      .split(delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    extras.forEach((p, idx) => {
      addRoot(`extra-${idx}`, basename(resolve(p)) || p, p);
    });
  }
  return roots;
}

export function replayLibraryPlugin(): {
  name: string;
  configureServer: (server: {
    middlewares: {
      use: (
        fn: (
          req: IncomingMessage,
          res: ServerResponse,
          next: () => void,
        ) => void,
      ) => void;
    };
  }) => void;
} {
  let roots: ResolvedRoot[] = [];
  const scanCache = new Map<string, CachedScan>();
  const treeCache = new Map<string, CachedTree>();
  const metaCache = new Map<string, CachedMeta>();

  const findRoot = (rootId: string | null): ResolvedRoot | undefined => {
    if (!rootId) return roots[0];
    return roots.find((r) => r.id === rootId);
  };

  async function inspectNodeShallow(absDir: string): Promise<{
    hasDirectReplay: boolean;
    hasChildren: boolean;
  }> {
    let entries: Dirent[];
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return { hasDirectReplay: false, hasChildren: false };
    }
    let hasDirectReplay = false;
    let hasChildren = false;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!NON_REPLAY_DIR_NAMES.has(entry.name)) {
          hasChildren = true;
        }
      } else if (
        entry.isFile() &&
        isKnownReplayJsonName(entry.name)
      ) {
        hasDirectReplay = true;
      }
      if (hasDirectReplay && hasChildren) {
        break;
      }
    }
    return { hasDirectReplay, hasChildren };
  }

  async function compactSingleChild(
    initialAbs: string,
    initialRel: string,
    initialName: string,
  ): Promise<{
    absPath: string;
    relPath: string;
    displayName: string;
    compacted: boolean;
  }> {
    let curAbs = initialAbs;
    let curRel = initialRel;
    const segments = [initialName];

    for (let depth = 0; depth < MAX_COMPACT_DEPTH; depth++) {
      let entries: Dirent[];
      try {
        entries = await readdir(curAbs, { withFileTypes: true });
      } catch {
        break;
      }
      const hasAnyReplay = entries.some(
        (e) =>
          e.isFile() &&
          e.name.toLowerCase().endsWith(".json") &&
          isKnownReplayJsonName(e.name),
      );
      if (hasAnyReplay) {
        break;
      }
      const subDirs = entries.filter(
        (e) => e.isDirectory() && !NON_REPLAY_DIR_NAMES.has(e.name),
      );
      if (subDirs.length !== 1) {
        break;
      }
      const nextName = subDirs[0].name;
      // 不要把末尾对局目录（如 game-0001）折叠进父路径里，保持队列叶子清晰
      if (/^game[-_]\d+$/i.test(nextName)) {
        break;
      }
      curAbs = join(curAbs, nextName);
      curRel = curRel === "" ? nextName : `${curRel}/${nextName}`;
      segments.push(nextName);
    }

    return {
      absPath: curAbs,
      relPath: curRel,
      displayName: segments.join("/"),
      compacted: segments.length > 1,
    };
  }

  async function handleRoots(res: ServerResponse): Promise<void> {
    const info: ReplayRootInfo[] = await Promise.all(
      roots.map(async (r) => ({
        id: r.id,
        label: r.label,
        available: await pathExists(r.absPath),
      })),
    );
    sendJson(res, 200, { available: true, roots: info });
  }

  async function handleTree(
    res: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const root = findRoot(params.get("root"));
    if (!root) {
      sendError(res, 404, "Unknown replay root");
      return;
    }
    const resolved = resolveSafeInRoot(root.absPath, params.get("dir") ?? "");
    if (!resolved) {
      sendError(res, 400, "Invalid relative directory path");
      return;
    }
    const showIgnored = params.get("showIgnored") === "1";
    const compact = params.get("compact") !== "0";
    const cacheKey = `${root.id}:${resolved.normalized}:${showIgnored ? 1 : 0}:${compact ? 1 : 0}`;
    const now = Date.now();
    const cached = treeCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now) {
      sendJson(res, 200, cached.response);
      return;
    }

    let dirents: Dirent[];
    try {
      dirents = await readdir(resolved.absPath, { withFileTypes: true });
    } catch (error) {
      sendError(
        res,
        404,
        error instanceof Error ? error.message : "Failed to read directory",
      );
      return;
    }

    let directReplays = 0;
    const rawDirs: Dirent[] = [];
    for (const d of dirents) {
      if (d.isDirectory()) {
        rawDirs.push(d);
      } else if (d.isFile() && isKnownReplayJsonName(d.name)) {
        directReplays++;
      }
    }

    const entries: TreeDirEntry[] = [];
    const allowCompact = compact && resolved.normalized !== "";
    await Promise.all(
      rawDirs.map(async (d) => {
        const ignored = NON_REPLAY_DIR_NAMES.has(d.name);
        if (ignored && !showIgnored) {
          return;
        }
        const childAbs = join(resolved.absPath, d.name);
        const childRel =
          resolved.normalized === "" ? d.name : `${resolved.normalized}/${d.name}`;

        const [stResult, compactedNode] = await Promise.all([
          resolved.normalized === ""
            ? stat(childAbs).catch(() => null)
            : Promise.resolve(null),
          allowCompact && !ignored
            ? compactSingleChild(childAbs, childRel, d.name)
            : Promise.resolve({
                absPath: childAbs,
                relPath: childRel,
                displayName: d.name,
                compacted: false,
              }),
        ]);
        const mtimeMs = stResult ? stResult.mtimeMs : 0;

        const shallow = await inspectNodeShallow(compactedNode.absPath);
        entries.push({
          name: compactedNode.displayName,
          path: compactedNode.relPath,
          rawName: d.name,
          mtimeMs,
          ignored,
          hasDirectReplay: shallow.hasDirectReplay,
          hasChildren: shallow.hasChildren,
          compacted: compactedNode.compacted,
        });
      }),
    );

    entries.sort((a, b) => {
      if (a.ignored !== b.ignored) {
        return a.ignored ? 1 : -1;
      }
      if (resolved.normalized === "") {
        return b.mtimeMs - a.mtimeMs;
      }
      return compareNaturalPaths(a.name, b.name);
    });

    const payload: TreeListingResponse = {
      root: root.id,
      dir: resolved.normalized,
      directReplays,
      entries,
    };
    treeCache.set(cacheKey, { expiresAt: now + TREE_CACHE_TTL_MS, response: payload });
    if (treeCache.size > 256) {
      const oldestKey = treeCache.keys().next().value;
      if (oldestKey !== undefined) {
        treeCache.delete(oldestKey);
      }
    }
    sendJson(res, 200, payload);
  }

  async function handleScan(
    res: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const root = findRoot(params.get("root"));
    if (!root) {
      sendError(res, 404, "Unknown replay root");
      return;
    }
    const resolved = resolveSafeInRoot(root.absPath, params.get("dir") ?? "");
    if (!resolved) {
      sendError(res, 400, "Invalid relative directory path");
      return;
    }

    const rawLimit = Number(params.get("limit"));
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.trunc(rawLimit), MAX_SCAN_LIMIT)
        : DEFAULT_SCAN_LIMIT;
    const refresh = params.get("refresh") === "1";

    const cacheKey = `${root.id}:${resolved.normalized}:${limit}`;
    const now = Date.now();
    if (refresh) {
      treeCache.clear();
    } else {
      const cached = scanCache.get(cacheKey);
      if (cached !== undefined && cached.expiresAt > now) {
        sendJson(res, 200, cached.response);
        return;
      }
    }

    const items: ScannedReplayItem[] = [];
    let truncated = false;
    const queue: Array<{ abs: string; rel: string }> = [
      { abs: resolved.absPath, rel: resolved.normalized },
    ];

    const processDirectory = async (current: { abs: string; rel: string }) => {
      if (items.length >= limit) {
        truncated = true;
        return;
      }
      let dirents: Dirent[];
      try {
        dirents = await readdir(current.abs, { withFileTypes: true });
      } catch {
        return;
      }

      const fileNames = new Set<string>();
      const subDirs: Array<{ abs: string; rel: string }> = [];
      const knownFiles: Dirent[] = [];
      const unknownJsonFiles: Dirent[] = [];

      for (const d of dirents) {
        if (d.isDirectory()) {
          if (!NON_REPLAY_DIR_NAMES.has(d.name)) {
            subDirs.push({
              abs: join(current.abs, d.name),
              rel: current.rel === "" ? d.name : `${current.rel}/${d.name}`,
            });
          }
        } else if (d.isFile()) {
          fileNames.add(d.name);
          if (
            d.name.toLowerCase().endsWith(".json") &&
            !isLikelyNonReplayJsonName(d.name)
          ) {
            if (isKnownReplayJsonName(d.name)) {
              knownFiles.push(d);
            } else {
              unknownJsonFiles.push(d);
            }
          }
        }
      }

      for (const sd of subDirs) {
        queue.push(sd);
      }

      const hasSidecarTrace = fileNames.has("plan_trace.json");
      const hasSide1Trace = fileNames.has("plan_trace.side1.json");

      // 若同目录已存在标准回放文件（如 game_state_log.json），不再嗅探同目录下其余杂项 json
      const candidates: Dirent[] = [...knownFiles];
      if (knownFiles.length === 0 && unknownJsonFiles.length > 0) {
        const sniffed = await Promise.all(
          unknownJsonFiles.map(async (jf) =>
            (await sniffFileHeader(join(current.abs, jf.name))) ? jf : null,
          ),
        );
        for (const match of sniffed) {
          if (match !== null) candidates.push(match);
        }
      }

      if (candidates.length === 0) return;

      const scannedDirItems = await Promise.all(
        candidates.map(async (jf): Promise<ScannedReplayItem> => {
          const fileAbs = join(current.abs, jf.name);
          let size = 0;
          let mtimeMs = 0;
          try {
            const st = await stat(fileAbs);
            size = st.size;
            mtimeMs = st.mtimeMs;
          } catch {
            // ignore stat errors
          }
          return {
            path: current.rel === "" ? jf.name : `${current.rel}/${jf.name}`,
            name: jf.name,
            size,
            mtimeMs,
            hasSidecarTrace,
            hasSide1Trace,
          };
        }),
      );

      for (const entry of scannedDirItems) {
        if (items.length >= limit) {
          truncated = true;
          break;
        }
        items.push(entry);
      }
    };

    while (queue.length > 0 && !truncated) {
      const batch = queue.splice(0, SCAN_CONCURRENCY);
      await Promise.all(batch.map((dir) => processDirectory(dir)));
    }

    items.sort((a, b) => compareNaturalPaths(a.path, b.path));

    const response: ScanReplaysResponse = {
      root: root.id,
      dir: resolved.normalized,
      items,
      truncated,
      totalFound: items.length,
    };

    scanCache.set(cacheKey, {
      expiresAt: now + SCAN_CACHE_TTL_MS,
      response,
    });
    if (scanCache.size > 64) {
      const oldestKey = scanCache.keys().next().value;
      if (oldestKey !== undefined) {
        scanCache.delete(oldestKey);
      }
    }

    sendJson(res, 200, response);
  }

  async function readSidecarMeta(absTracePath: string): Promise<ReplaySidecarMeta | null> {
    let st;
    try {
      st = await stat(absTracePath);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size > MAX_META_FILE_BYTES) {
      return null;
    }
    const cached = metaCache.get(absTracePath);
    if (cached !== undefined && cached.mtimeMs === st.mtimeMs) {
      return cached.meta;
    }
    try {
      const rawText = await readFile(absTracePath, "utf8");
      const meta = parsePlanTraceSummary(JSON.parse(rawText));
      metaCache.set(absTracePath, { mtimeMs: st.mtimeMs, meta });
      if (metaCache.size > 4000) {
        const oldestKey = metaCache.keys().next().value;
        if (oldestKey !== undefined) {
          metaCache.delete(oldestKey);
        }
      }
      return meta;
    } catch {
      metaCache.set(absTracePath, { mtimeMs: st.mtimeMs, meta: null });
      return null;
    }
  }

  async function handleMetaBatch(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      sendError(res, 400, "Invalid JSON body");
      return;
    }
    const rec =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>)
        : {};
    const root = findRoot(typeof rec.root === "string" ? rec.root : null);
    if (!root) {
      sendError(res, 404, "Unknown replay root");
      return;
    }
    const rawPaths = Array.isArray(rec.paths) ? rec.paths : [];
    const paths = rawPaths
      .filter((p): p is string => typeof p === "string")
      .slice(0, MAX_META_BATCH);

    const metas: Record<string, ReplaySidecarMeta> = {};
    await Promise.all(
      paths.map(async (relPath) => {
        const resolved = resolveSafeInRoot(root.absPath, relPath);
        if (!resolved) return;
        const dirAbs = dirname(resolved.absPath);
        let meta = await readSidecarMeta(join(dirAbs, "plan_trace.json"));
        if (meta === null) {
          meta = await readSidecarMeta(join(dirAbs, "plan_trace.side1.json"));
        }
        if (meta !== null) {
          metas[relPath] = meta;
        }
      }),
    );

    sendJson(res, 200, { metas });
  }

  async function handleFile(
    res: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const root = findRoot(params.get("root"));
    if (!root) {
      sendError(res, 404, "Unknown replay root");
      return;
    }
    const relPath = params.get("path") ?? "";
    const resolved = resolveSafeInRoot(root.absPath, relPath);
    if (!resolved || !resolved.normalized.toLowerCase().endsWith(".json")) {
      sendError(res, 400, "Invalid replay file path");
      return;
    }

    let st;
    try {
      st = await stat(resolved.absPath);
    } catch {
      sendError(res, 404, "Replay file not found");
      return;
    }
    if (!st.isFile()) {
      sendError(res, 404, "Not a file");
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(st.size),
      "Cache-Control": "no-store",
    });
    const stream = createReadStream(resolved.absPath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
  }

  async function readTraceDetail(absTracePath: string) {
    try {
      const st = await stat(absTracePath);
      if (!st.isFile() || st.size > MAX_TRACE_FILE_BYTES) {
        return null;
      }
      const rawText = await readFile(absTracePath, "utf8");
      return parsePlanTraceDetail(JSON.parse(rawText));
    } catch {
      return null;
    }
  }

  async function handleTrace(
    res: ServerResponse,
    params: URLSearchParams,
  ): Promise<void> {
    const root = findRoot(params.get("root"));
    if (!root) {
      sendError(res, 404, "Unknown replay root");
      return;
    }
    const relPath = params.get("path") ?? "";
    const resolved = resolveSafeInRoot(root.absPath, relPath);
    if (!resolved) {
      sendError(res, 400, "Invalid replay file path");
      return;
    }

    const dirAbs = dirname(resolved.absPath);
    const [side0, side1] = await Promise.all([
      readTraceDetail(join(dirAbs, "plan_trace.json")),
      readTraceDetail(join(dirAbs, "plan_trace.side1.json")),
    ]);

    const payload: PlanTraceDetailResponse = { side0, side1 };
    sendJson(res, 200, payload);
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    const rawUrl = req.url ?? "";
    if (!rawUrl.startsWith("/api/replays/")) {
      return false;
    }

    const parsed = new URL(rawUrl, "http://localhost");
    const route = parsed.pathname.slice("/api/replays/".length);

    if (req.method === "GET" && route === "roots") {
      await handleRoots(res);
      return true;
    }
    if (req.method === "GET" && route === "tree") {
      await handleTree(res, parsed.searchParams);
      return true;
    }
    if (req.method === "GET" && route === "scan") {
      await handleScan(res, parsed.searchParams);
      return true;
    }
    if (req.method === "POST" && route === "meta") {
      await handleMetaBatch(req, res);
      return true;
    }
    if (req.method === "GET" && route === "file") {
      await handleFile(res, parsed.searchParams);
      return true;
    }
    if (req.method === "GET" && route === "trace") {
      await handleTrace(res, parsed.searchParams);
      return true;
    }

    sendError(res, 404, "Unknown replay library endpoint");
    return true;
  }

  return {
    name: "replay-library-plugin",
    configureServer(server) {
      const standaloneDir = resolve(process.cwd());
      roots = buildRoots(standaloneDir);

      server.middlewares.use(
        async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
          try {
            const handled = await handleRequest(req, res);
            if (!handled) {
              next();
            }
          } catch (error) {
            console.error("[replay-library] Middleware error:", error);
            if (!res.headersSent) {
              sendError(
                res,
                500,
                error instanceof Error ? error.message : "Internal error",
              );
            }
          }
        },
      );

      console.log(
        `[replay-library] Mounted roots: ${roots.map((r) => `${r.id}=${r.absPath}`).join(", ")}`,
      );
    },
  };
}
