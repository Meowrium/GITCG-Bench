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
  CURRENT_VERSION,
  deserializeGameStateLog,
  serializeGameStateLog,
  type Version,
} from "@gi-tcg/core";
import getData from "@gi-tcg/data";
import { StandaloneChessboard } from "@gi-tcg/web-ui-core";
import "@gi-tcg/web-ui-core/style.css";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { LOCAL_ASSETS_MANAGER } from "./localAssetsManager";
import { playerLabel, readPlayerLabelsFromLog } from "./playerLabels";
import { ReplayCompactNav } from "./ReplayCompactNav";
import { ReplayFolderTree } from "./ReplayFolderTree";
import { ReplayQuickSwitcher } from "./ReplayQuickSwitcher";
import { ReplayRightDrawer, type RightDrawerTab } from "./ReplayRightDrawer";
import { ReplayVirtualQueue } from "./ReplayVirtualQueue";
import {
  attachDecisions,
  collectDecisions,
  type StandaloneLogEntry,
} from "./replayDecisions";
import { ReplayFrameBuilder, SPECTATOR_OPP } from "./replayFrames";
import {
  formatCompactDisplayPath,
  shortenHashSegment,
  type PlanTraceDetailResponse,
  type ReplayRootInfo,
  type ReplaySidecarMeta,
} from "./replayLibraryCore";
import {
  buildReplayTimeline,
  clampIndex,
  computeLandingStep,
  roundAtStep,
  seekCheckpoint,
  seekEnd,
  seekRound,
  seekStart,
  type ReplayLandingStrategy,
} from "./replayTimeline";
import {
  buildVirtualTreeListing,
  fetchReplayFileJson,
  fetchReplayMetaBatch,
  fetchReplayTraceDetail,
  fetchReplayTree,
  pickBrowserFolderReplays,
  readBrowserSidecarMetas,
  readBrowserTraceDetail,
  scanReplayFolder,
  type BrowserFolderBundle,
  type ReplayQueueItem,
} from "./replayWorkbenchApi";
import {
  ReplayLruCache,
  exportReviewsAsCsv,
  exportReviewsAsJson,
  loadReviewAnnotations,
  loadWorkbenchPrefs,
  readWorkbenchUrlState,
  saveReviewAnnotations,
  saveWorkbenchPrefs,
  writeWorkbenchUrlState,
  type ParsedReplayData,
  type ReviewAnnotation,
  type ReviewTag,
  type WorkbenchPrefs,
} from "./replayWorkbenchStore";

export interface ReplayWorkbenchProps {
  localRoots: readonly ReplayRootInfo[];
  initialSourceMode: "local" | "browser";
  initialBrowserBundle?: BrowserFolderBundle | null;
  onBackHome: () => void;
}

const MIN_STEP_MS = 100;
const MAX_STEP_MS = 5000;

export function ReplayWorkbench(props: ReplayWorkbenchProps) {
  const initialPrefs = loadWorkbenchPrefs();
  const initialUrl = readWorkbenchUrlState();

  const [prefs, setPrefs] = createSignal<WorkbenchPrefs>(initialPrefs);
  const [annotations, setAnnotations] = createSignal<
    Record<string, ReviewAnnotation>
  >(loadReviewAnnotations());

  const [sourceMode, setSourceMode] = createSignal<"local" | "browser">(
    props.initialSourceMode,
  );
  const [browserBundle, setBrowserBundle] =
    createSignal<BrowserFolderBundle | null>(props.initialBrowserBundle ?? null);

  const availableLocalRoots = createMemo(() =>
    props.localRoots.filter((r) => r.available),
  );
  const [rootId, setRootId] = createSignal<string>(
    initialUrl.root ||
      untrack(() => availableLocalRoots()[0]?.id ?? props.localRoots[0]?.id) ||
      "gi-agent-output",
  );
  const [currentDir, setCurrentDir] = createSignal<string>(
    props.initialSourceMode === "local" ? (initialUrl.dir ?? "") : "",
  );

  // 左侧默认在无指定文件时展开以选局；有直达文件时默认收起保持最大棋盘
  const [leftOpen, setLeftOpen] = createSignal<boolean>(
    initialPrefs.leftPinned ||
      (props.initialSourceMode === "local" && !initialUrl.file),
  );
  const [rightOpen, setRightOpen] = createSignal<boolean>(
    initialPrefs.rightPinned,
  );
  const [rightTab, setRightTab] = createSignal<RightDrawerTab>("jump");
  const [quickSwitcherOpen, setQuickSwitcherOpen] = createSignal(false);
  const [treeRefreshToken, setTreeRefreshToken] = createSignal(0);

  const [items, setItems] = createSignal<ReplayQueueItem[]>(
    props.initialSourceMode === "browser" && props.initialBrowserBundle
      ? props.initialBrowserBundle.items
      : [],
  );
  const [scanning, setScanning] = createSignal(false);
  const [scanTruncated, setScanTruncated] = createSignal(false);
  const [scanError, setScanError] = createSignal<string | null>(null);
  const [filteredPaths, setFilteredPaths] = createSignal<string[]>([]);

  const [activePath, setActivePath] = createSignal<string | null>(
    props.initialSourceMode === "local"
      ? (initialUrl.file ?? null)
      : (props.initialBrowserBundle?.items[0]?.path ?? null),
  );
  const [stepIndex, setStepIndex] = createSignal<number>(0);
  const [playing, setPlaying] = createSignal(false);
  const [toastText, setToastText] = createSignal<string | null>(null);

  // 伴生元数据与已缓存步数/标签（独立存储避免整表克隆）
  const [metas, setMetas] = createSignal<Record<string, ReplaySidecarMeta>>({});
  const [cachedSteps, setCachedSteps] = createSignal<Record<string, number>>({});
  const [cachedLabels, setCachedLabels] = createSignal<
    Record<string, Partial<Record<0 | 1, string>>>
  >({});
  const [cacheVersion, setCacheVersion] = createSignal(0);
  const [loadingPath, setLoadingPath] = createSignal<string | null>(null);

  const [traceLoading, setTraceLoading] = createSignal(false);
  const [traceDetail, setTraceDetail] =
    createSignal<PlanTraceDetailResponse | null>(null);

  const replayCache = new ReplayLruCache(24);
  const inFlightLoads = new Map<string, Promise<ParsedReplayData>>();
  const builders: readonly ReplayFrameBuilder[] = [
    new ReplayFrameBuilder(),
    new ReplayFrameBuilder(),
  ];

  let pendingUrlStep: number | undefined = initialUrl.step;
  let previousRoundForKeep = 0;
  let scanEpoch = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let readMarkTimer: ReturnType<typeof setTimeout> | null = null;
  let playTimer: ReturnType<typeof setInterval> | null = null;

  const updatePrefs = (updater: (prev: WorkbenchPrefs) => WorkbenchPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      saveWorkbenchPrefs(next);
      return next;
    });
  };

  const updateAnnotation = (
    path: string,
    updater: (prev: ReviewAnnotation) => ReviewAnnotation,
  ) => {
    setAnnotations((prev) => {
      const next = {
        ...prev,
        [path]: {
          ...updater(prev[path] ?? {}),
          updatedAt: Date.now(),
        },
      };
      saveReviewAnnotations(next);
      return next;
    });
  };

  const cacheKeyFor = (path: string) =>
    sourceMode() === "local" ? `local:${rootId()}:${path}` : `browser:${path}`;

  const itemByPath = createMemo(() => {
    const map = new Map<string, ReplayQueueItem>();
    for (const item of items()) {
      map.set(item.path, item);
    }
    return map;
  });

  const activeItemsList = createMemo(() => {
    const fp = filteredPaths();
    if (fp.length > 0) return fp;
    return items().map((it) => it.path);
  });

  const queuePosition = createMemo(() => {
    const cur = activePath();
    if (!cur) return -1;
    return activeItemsList().indexOf(cur);
  });

  const activeParsed = createMemo<ParsedReplayData | undefined>(() => {
    void cacheVersion();
    const cur = activePath();
    if (!cur) return undefined;
    return replayCache.get(cacheKeyFor(cur));
  });

  const activeLogs = createMemo<readonly StandaloneLogEntry[]>(
    () => activeParsed()?.logs ?? [],
  );
  const activeTimeline = createMemo(() => buildReplayTimeline(activeLogs()));
  const totalSteps = () => activeLogs().length;
  const lastStep = () => Math.max(totalSteps() - 1, 0);

  const activeFrame = createMemo(() => {
    const logs = activeLogs();
    if (logs.length === 0) return null;
    const who = prefs().viewingWho;
    const frames = builders[who].framesFor(logs, who, prefs().spectating);
    return frames[Math.min(stepIndex(), frames.length - 1)] ?? null;
  });

  const activeMeta = createMemo<ReplaySidecarMeta | undefined>(() => {
    const p = activePath();
    return p ? metas()[p] : undefined;
  });

  const activeAnnotation = createMemo<ReviewAnnotation>(() => {
    const p = activePath();
    return p ? (annotations()[p] ?? {}) : {};
  });

  const labelOf = (who: 0 | 1): string | undefined =>
    activeParsed()?.labels?.[who] ?? playerLabel(who);

  const showSwitchToast = (path: string) => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
    }
    const list = activeItemsList();
    const idx = list.indexOf(path);
    const meta = metas()[path];
    const parts: string[] = [];
    if (idx >= 0) parts.push(`${idx + 1}/${list.length}`);
    parts.push(formatCompactDisplayPath(path, currentDir()));
    if (meta?.result) parts.push(meta.result.toUpperCase());
    if (meta?.rounds !== undefined) parts.push(`R${meta.rounds}`);
    if (meta?.fallbackCount !== undefined && meta.fallbackCount > 0) {
      parts.push(`FB:${meta.fallbackCount}`);
    }
    setToastText(parts.join(" · "));
    toastTimer = setTimeout(() => setToastText(null), 1600);
  };

  const loadReplayPath = async (
    relPath: string,
  ): Promise<ParsedReplayData> => {
    const key = cacheKeyFor(relPath);
    const hit = replayCache.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const pending = inFlightLoads.get(key);
    if (pending !== undefined) {
      return pending;
    }

    const promise = (async (): Promise<ParsedReplayData> => {
      try {
        const rawUnknown =
          sourceMode() === "local"
            ? await fetchReplayFileJson(rootId(), relPath)
            : await (async () => {
                const item = itemByPath().get(relPath);
                if (!item?.source) {
                  throw new Error("找不到本地文件句柄");
                }
                return JSON.parse(await item.source.text()) as unknown;
              })();
        const raw = rawUnknown as Parameters<typeof deserializeGameStateLog>[1] & {
          gv?: Version;
          decisions?: unknown;
          labels?: unknown;
        };
        const gv = (raw?.gv ?? CURRENT_VERSION) as Version;
        const logs = attachDecisions(
          deserializeGameStateLog(getData(gv), raw),
          raw?.decisions,
        );
        const labels = readPlayerLabelsFromLog(raw?.labels);
        const parsed: ParsedReplayData = { logs, labels };
        replayCache.set(key, parsed);
        setCachedSteps((prev) => ({ ...prev, [relPath]: logs.length }));
        if (labels[0] !== undefined || labels[1] !== undefined) {
          setCachedLabels((prev) => ({ ...prev, [relPath]: labels }));
        }
        setCacheVersion((v) => v + 1);
        return parsed;
      } catch (error) {
        const parsed: ParsedReplayData = {
          logs: [],
          error: error instanceof Error ? error.message : String(error),
        };
        replayCache.set(key, parsed);
        setCacheVersion((v) => v + 1);
        return parsed;
      } finally {
        inFlightLoads.delete(key);
      }
    })();

    inFlightLoads.set(key, promise);
    return promise;
  };

  let prefetchToken = 0;
  const prefetchAround = (centerPath: string) => {
    const token = ++prefetchToken;
    const list = activeItemsList();
    const pos = list.indexOf(centerPath);
    if (pos < 0) return;
    const neighbors = [list[pos + 1], list[pos + 2], list[pos - 1]].filter(
      (p): p is string => Boolean(p),
    );
    void (async () => {
      for (const p of neighbors) {
        if (token !== prefetchToken) return;
        if (replayCache.get(cacheKeyFor(p)) !== undefined) continue;
        await loadReplayPath(p);
        await new Promise((r) => setTimeout(r, 0));
      }
    })();
  };

  // 加载当前目录（仅 local 模式按目录扫描；browser 模式直接从 bundle 过滤前缀）
  const loadScopeDir = async (dir: string, forceRefresh = false) => {
    setCurrentDir(dir);
    setScanError(null);

    if (sourceMode() === "browser") {
      const all = browserBundle()?.items ?? [];
      const prefix = dir === "" ? "" : `${dir}/`;
      const scoped =
        prefix === "" ? all : all.filter((it) => it.path.startsWith(prefix));
      setItems(scoped);
      setScanTruncated(false);
      if (scoped.length > 0 && (!activePath() || !scoped.some((i) => i.path === activePath()))) {
        setActivePath(scoped[0].path);
      }
      return;
    }

    // 避免一进根目录就全盘扫描 30 万文件；根目录仅在用户显式点击或存在直属文件时扫描
    if (dir === "" && !forceRefresh) {
      setItems([]);
      setScanTruncated(false);
      return;
    }

    const epoch = ++scanEpoch;
    setScanning(true);
    try {
      const res = await scanReplayFolder({
        root: rootId(),
        dir,
        limit: 5000,
        refresh: forceRefresh,
      });
      if (epoch !== scanEpoch) return;
      const scanned: ReplayQueueItem[] = res.items.map((it) => ({
        id: `${rootId()}:${it.path}`,
        path: it.path,
        name: it.name,
        size: it.size,
        mtimeMs: it.mtimeMs,
        hasSidecarTrace: it.hasSidecarTrace,
        hasSide1Trace: it.hasSide1Trace,
      }));
      setItems(scanned);
      setScanTruncated(res.truncated);
      if (scanned.length > 0) {
        const current = activePath();
        if (!current || !scanned.some((s) => s.path === current)) {
          setActivePath(scanned[0].path);
        }
      } else {
        setActivePath(null);
      }
    } catch (error) {
      if (epoch !== scanEpoch) return;
      setScanError(error instanceof Error ? error.message : String(error));
    } finally {
      if (epoch === scanEpoch) {
        setScanning(false);
      }
    }
  };

  onMount(() => {
    if (sourceMode() === "local" && currentDir() !== "") {
      void loadScopeDir(currentDir(), false);
    }
  });

  // 切换 activePath 时：记录上一局回合、异步读日志、按落点策略定位、触发滑窗预读与已读标记
  createEffect(
    on(
      () => activePath(),
      (path, prevPath) => {
        if (prevPath !== undefined && prevPath !== null && prevPath !== path) {
          previousRoundForKeep = roundAtStep(activeLogs(), stepIndex());
        }
        if (!path) return;

        if (readMarkTimer !== null) {
          clearTimeout(readMarkTimer);
          readMarkTimer = null;
        }

        const cached = replayCache.get(cacheKeyFor(path));
        if (cached !== undefined) {
          const tl = buildReplayTimeline(cached.logs);
          const targetStep =
            pendingUrlStep !== undefined
              ? clampIndex(tl, pendingUrlStep)
              : computeLandingStep(
                  tl,
                  prefs().landingStrategy,
                  previousRoundForKeep,
                );
          pendingUrlStep = undefined;
          setStepIndex(targetStep);
          prefetchAround(path);
          readMarkTimer = setTimeout(() => {
            if (activePath() === path && !annotations()[path]?.read) {
              updateAnnotation(path, (prev) => ({ ...prev, read: true }));
            }
          }, 350);
          return;
        }

        setLoadingPath(path);
        const expectedPath = path;
        void loadReplayPath(path).then((parsed) => {
          if (untrack(() => loadingPath()) === expectedPath) {
            setLoadingPath(null);
          }
          if (untrack(() => activePath()) !== expectedPath) return;
          const tl = buildReplayTimeline(parsed.logs);
          const targetStep =
            pendingUrlStep !== undefined
              ? clampIndex(tl, pendingUrlStep)
              : computeLandingStep(
                  tl,
                  untrack(() => prefs().landingStrategy),
                  previousRoundForKeep,
                );
          pendingUrlStep = undefined;
          setStepIndex(targetStep);
          prefetchAround(expectedPath);
          readMarkTimer = setTimeout(() => {
            if (
              untrack(() => activePath()) === expectedPath &&
              !untrack(() => annotations()[expectedPath]?.read)
            ) {
              updateAnnotation(expectedPath, (prev) => ({ ...prev, read: true }));
            }
          }, 350);
        });
      },
    ),
  );

  // URL 状态同步（只写 local 模式路径，不破坏 ?p0/?p1）
  createEffect(() => {
    if (sourceMode() !== "local") return;
    writeWorkbenchUrlState({
      mode: "workbench",
      root: rootId(),
      dir: currentDir(),
      file: activePath() ?? undefined,
      step: activePath() ? stepIndex() : undefined,
    });
  });

  // 右侧 Trace 抽屉按需拉取
  createEffect(() => {
    const open = rightOpen();
    const tab = rightTab();
    const path = activePath();
    if (!open || tab !== "trace" || !path) return;

    let cancelled = false;
    setTraceLoading(true);
    const loadTrace =
      sourceMode() === "local"
        ? fetchReplayTraceDetail(rootId(), path)
        : browserBundle()
          ? readBrowserTraceDetail(browserBundle()!, path)
          : Promise.resolve({ side0: null, side1: null });

    const expectedPath = path;
    void loadTrace
      .then((detail) => {
        if (!cancelled && untrack(() => activePath()) === expectedPath) {
          setTraceDetail(detail);
        }
      })
      .catch(() => {
        if (!cancelled && untrack(() => activePath()) === expectedPath) {
          setTraceDetail({ side0: null, side1: null });
        }
      })
      .finally(() => {
        if (!cancelled) setTraceLoading(false);
      });

    onCleanup(() => {
      cancelled = true;
    });
  });

  const handleRequestMeta = async (paths: string[]) => {
    const missing = paths.filter((p) => metas()[p] === undefined);
    if (missing.length === 0) return;

    try {
      const fetched =
        sourceMode() === "local"
          ? await fetchReplayMetaBatch(rootId(), missing)
          : browserBundle()
            ? await readBrowserSidecarMetas(browserBundle()!, missing)
            : {};
      // 标记已尝试过但没有伴生 trace 的条目为空对象，避免重复请求
      setMetas((prev) => {
        const next = { ...prev };
        for (const p of missing) {
          next[p] = fetched[p] ?? {};
        }
        return next;
      });
    } catch {
      // ignore transient meta fetch failures
    }
  };

  const selectMatch = (path: string, fromDrawer = false) => {
    if (path !== activePath()) {
      setActivePath(path);
      showSwitchToast(path);
    }
    if (fromDrawer && !prefs().leftPinned) {
      setLeftOpen(false);
    }
  };

  const stepByMatch = (delta: -1 | 1) => {
    const list = activeItemsList();
    if (list.length === 0) return;
    const pos = queuePosition();
    const nextPos = Math.max(
      0,
      Math.min((pos < 0 ? 0 : pos) + delta, list.length - 1),
    );
    if (list[nextPos] && list[nextPos] !== activePath()) {
      selectMatch(list[nextPos]);
    }
  };

  const jumpNextUnread = () => {
    const list = activeItemsList();
    if (list.length === 0) return;
    const ann = annotations();
    const start = Math.max(queuePosition(), -1);
    for (let i = start + 1; i < list.length; i++) {
      if (!ann[list[i]]?.read) {
        selectMatch(list[i]);
        return;
      }
    }
    for (let i = 0; i <= start; i++) {
      if (!ann[list[i]]?.read) {
        selectMatch(list[i]);
        return;
      }
    }
  };

  // 自动播放控制
  const stopTimer = () => {
    if (playTimer !== null) {
      clearInterval(playTimer);
      playTimer = null;
    }
  };

  const tickPlay = () => {
    if (stepIndex() < lastStep()) {
      setStepIndex((s) => s + 1);
      return;
    }
    if (prefs().autoNextOnPlayEnd) {
      const list = activeItemsList();
      const pos = queuePosition();
      if (pos >= 0 && pos < list.length - 1) {
        selectMatch(list[pos + 1]);
        return;
      }
    }
    stopTimer();
    setPlaying(false);
  };

  const restartTimer = () => {
    stopTimer();
    playTimer = setInterval(tickPlay, prefs().stepDelayMs);
  };

  const togglePlay = () => {
    if (playing()) {
      stopTimer();
      setPlaying(false);
      return;
    }
    if (stepIndex() >= lastStep() && queuePosition() >= activeItemsList().length - 1) {
      setStepIndex(0);
    }
    setPlaying(true);
    restartTimer();
  };

  const adjustSpeed = (delta: number) => {
    updatePrefs((p) => ({
      ...p,
      stepDelayMs: Math.max(
        MIN_STEP_MS,
        Math.min(MAX_STEP_MS, p.stepDelayMs + delta),
      ),
    }));
    if (playing()) {
      restartTimer();
    }
  };

  const toggleStarFor = (path: string) => {
    updateAnnotation(path, (prev) => ({ ...prev, starred: !prev.starred }));
  };

  const setTagFor = (path: string, tag: ReviewTag) => {
    updateAnnotation(path, (prev) => ({ ...prev, tag }));
    if (tag !== "" && prefs().autoAdvanceOnTag) {
      stepByMatch(1);
    }
  };

  const seek = (next: number) => {
    setStepIndex(clampIndex(activeTimeline(), next));
  };

  const handleOpenBrowserFolder = async () => {
    const bundle = await pickBrowserFolderReplays();
    if (!bundle) return;
    replayCache.clear();
    setSourceMode("browser");
    setBrowserBundle(bundle);
    setMetas({});
    setCachedSteps({});
    setCachedLabels({});
    setCurrentDir("");
    setItems(bundle.items);
    setScanTruncated(false);
    setScanError(null);
    setActivePath(bundle.items[0]?.path ?? null);
    setLeftOpen(true);
  };

  const exportCurrentLog = () => {
    const logs = activeLogs();
    if (logs.length === 0) return;
    const serialized = serializeGameStateLog([...logs]);
    const blob = new Blob(
      [
        JSON.stringify({
          ...serialized,
          gv: CURRENT_VERSION,
          decisions: collectDecisions(logs),
          labels: {
            p0: labelOf(0) ?? null,
            p1: labelOf(1) ?? null,
          },
        }),
      ],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gameLog.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  // 左侧栏拖拽调宽
  const startResizeLeft = (e: MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = prefs().leftWidth;
    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.max(
        260,
        Math.min(540, startWidth + (moveEvent.clientX - startX)),
      );
      updatePrefs((p) => ({ ...p, leftWidth: next }));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // 全局工作台快捷键
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setQuickSwitcherOpen((o) => !o);
        return;
      }
      if (quickSwitcherOpen()) return;
      if (document.querySelector("dialog[open]") !== null) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }

      const tl = activeTimeline();
      const lower = event.key.toLowerCase();

      switch (event.key) {
        case "ArrowLeft":
          event.preventDefault();
          seek(event.shiftKey ? seekCheckpoint(tl, stepIndex(), -1) : stepIndex() - 1);
          return;
        case "ArrowRight":
          event.preventDefault();
          seek(event.shiftKey ? seekCheckpoint(tl, stepIndex(), 1) : stepIndex() + 1);
          return;
        case "PageUp":
          event.preventDefault();
          seek(seekRound(tl, stepIndex(), -1));
          return;
        case "PageDown":
          event.preventDefault();
          seek(seekRound(tl, stepIndex(), 1));
          return;
        case "Home":
          event.preventDefault();
          seek(seekStart(tl));
          return;
        case "End":
          event.preventDefault();
          seek(seekEnd(tl));
          return;
        case " ":
          event.preventDefault();
          togglePlay();
          return;
        case "/":
          event.preventDefault();
          setQuickSwitcherOpen(true);
          return;
        case "[":
          event.preventDefault();
          stepByMatch(-1);
          return;
        case "]":
          event.preventDefault();
          stepByMatch(1);
          return;
        case "Escape":
          if (leftOpen() && !prefs().leftPinned) {
            event.preventDefault();
            setLeftOpen(false);
          } else if (rightOpen() && !prefs().rightPinned) {
            event.preventDefault();
            setRightOpen(false);
          }
          return;
      }

      if (lower === "j") {
        event.preventDefault();
        if (event.shiftKey) {
          jumpNextUnread();
        } else {
          stepByMatch(1);
        }
      } else if (lower === "k") {
        event.preventDefault();
        stepByMatch(-1);
      } else if (lower === "l") {
        event.preventDefault();
        setLeftOpen((o) => !o);
      } else if (lower === "i") {
        event.preventDefault();
        setRightOpen((o) => !o);
      } else if (lower === "z") {
        event.preventDefault();
        setLeftOpen(false);
        setRightOpen(false);
      } else if (lower === "s") {
        event.preventDefault();
        updatePrefs((p) => ({ ...p, spectating: !p.spectating }));
      } else if (lower === "f") {
        event.preventDefault();
        updatePrefs((p) => ({
          ...p,
          viewingWho: (1 - p.viewingWho) as 0 | 1,
        }));
      } else if (lower === "b" && activePath()) {
        event.preventDefault();
        toggleStarFor(activePath()!);
      } else if (event.key === "1" && activePath()) {
        event.preventDefault();
        const cur = annotations()[activePath()!]?.tag ?? "";
        setTagFor(activePath()!, cur === "ok" ? "" : "ok");
      } else if (event.key === "2" && activePath()) {
        event.preventDefault();
        const cur = annotations()[activePath()!]?.tag ?? "";
        setTagFor(activePath()!, cur === "suspect" ? "" : "suspect");
      } else if (event.key === "3" && activePath()) {
        event.preventDefault();
        const cur = annotations()[activePath()!]?.tag ?? "";
        setTagFor(activePath()!, cur === "bug" ? "" : "bug");
      }
    };

    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  onCleanup(() => {
    stopTimer();
    if (toastTimer !== null) clearTimeout(toastTimer);
    if (readMarkTimer !== null) clearTimeout(readMarkTimer);
  });

  const breadcrumbs = createMemo(() => {
    const dir = currentDir();
    if (dir === "") return [];
    const segs = dir.split("/").filter(Boolean);
    return segs.map((seg, idx) => ({
      label: shortenHashSegment(seg),
      full: seg,
      path: segs.slice(0, idx + 1).join("/"),
    }));
  });

  const loadTreeChildren = async (dir: string) => {
    if (sourceMode() === "browser") {
      return buildVirtualTreeListing(browserBundle()?.items ?? [], dir);
    }
    return fetchReplayTree({
      root: rootId(),
      dir,
      showIgnored: prefs().showIgnoredDirs,
      compact: true,
    });
  };

  return (
    <div class="replay-workbench">
      {/* 极简 34px 顶栏 */}
      <header class="wb-topbar">
        <div class="wb-topbar-left">
          <button
            type="button"
            class="wb-btn wb-btn--drawer-toggle"
            classList={{ "wb-btn--active": leftOpen() }}
            title="展开/收起目录与队列 (L)"
            onClick={() => setLeftOpen((o) => !o)}
          >
            ☰ 目录/队列
            <Show when={activeItemsList().length > 0}>
              <span class="wb-count-badge">
                {queuePosition() >= 0 ? `${queuePosition() + 1}/` : ""}
                {activeItemsList().length}
              </span>
            </Show>
          </button>

          <Show
            when={sourceMode() === "local"}
            fallback={
              <div class="wb-source-group">
                <span class="wb-source-badge">
                  📂 {browserBundle()?.rootLabel ?? "本地目录"}
                </span>
                <button
                  type="button"
                  class="wb-btn"
                  onClick={() => void handleOpenBrowserFolder()}
                >
                  换文件夹
                </button>
                <Show when={availableLocalRoots().length > 0}>
                  <button
                    type="button"
                    class="wb-btn"
                    onClick={() => {
                      replayCache.clear();
                      setSourceMode("local");
                      setCurrentDir("");
                      setItems([]);
                      setActivePath(null);
                      setLeftOpen(true);
                    }}
                  >
                    切回本地库
                  </button>
                </Show>
              </div>
            }
          >
            <select
              class="wb-select"
              value={rootId()}
              onChange={(e) => {
                replayCache.clear();
                setRootId(e.currentTarget.value);
                setCurrentDir("");
                setItems([]);
                setActivePath(null);
                setLeftOpen(true);
              }}
              title="切换本地对局库根目录"
            >
              <For each={props.localRoots}>
                {(r) => (
                  <option value={r.id} disabled={!r.available}>
                    {r.label}
                    {r.available ? "" : " (未找到)"}
                  </option>
                )}
              </For>
            </select>
          </Show>

          <nav class="wb-breadcrumbs" aria-label="目录面包屑">
            <button
              type="button"
              class="wb-crumb"
              classList={{ "wb-crumb--cur": currentDir() === "" }}
              onClick={() => void loadScopeDir("")}
            >
              root
            </button>
            <For each={breadcrumbs()}>
              {(crumb, i) => (
                <>
                  <span class="wb-crumb-sep">/</span>
                  <button
                    type="button"
                    class="wb-crumb"
                    classList={{
                      "wb-crumb--cur": i() === breadcrumbs().length - 1,
                    }}
                    title={crumb.full}
                    onClick={() => void loadScopeDir(crumb.path)}
                  >
                    {crumb.label}
                  </button>
                </>
              )}
            </For>
          </nav>
        </div>

        <div class="wb-topbar-center">
          <Show when={activePath()}>
            {(path) => (
              <span class="wb-active-chip" title={path()}>
                <Show when={activeMeta()?.result}>
                  <span
                    class={`wb-mini-res wb-mini-res--${activeMeta()?.result ?? "unknown"}`}
                  >
                    {activeMeta()?.result?.toUpperCase()}
                  </span>
                </Show>
                <span class="wb-active-name">
                  {formatCompactDisplayPath(path(), currentDir())}
                </span>
                <Show when={activeMeta()?.rounds !== undefined}>
                  <span class="wb-active-stat">R{activeMeta()?.rounds}</span>
                </Show>
                <Show when={activeMeta()?.fallbackCount !== undefined}>
                  <span
                    class="wb-active-stat"
                    classList={{
                      "wb-fb-warn": (activeMeta()?.fallbackCount ?? 0) > 0,
                    }}
                  >
                    FB:{activeMeta()?.fallbackCount}
                  </span>
                </Show>
                <Show when={labelOf(0) || labelOf(1)}>
                  <span class="wb-active-labels">
                    {labelOf(0) ?? "?"} vs {labelOf(1) ?? "?"}
                  </span>
                </Show>
              </span>
            )}
          </Show>
        </div>

        <div class="wb-topbar-right">
          <select
            class="wb-select"
            value={prefs().landingStrategy}
            title="切到下一局时的默认落点"
            onChange={(e) =>
              updatePrefs((p) => ({
                ...p,
                landingStrategy: e.currentTarget.value as ReplayLandingStrategy,
              }))
            }
          >
            <option value="start">落点: 开局</option>
            <option value="firstAction">落点: 首行动</option>
            <option value="end">落点: 终局</option>
            <option value="keepRound">落点: 同回合</option>
          </select>

          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--active": prefs().spectating }}
            title="观战模式：单块棋盘显示双方手牌与骰子 (S)"
            onClick={() =>
              updatePrefs((p) => ({ ...p, spectating: !p.spectating }))
            }
          >
            👁 观战
          </button>

          <button
            type="button"
            class="wb-btn"
            title="翻转先手 / 后手视角 (F)"
            onClick={() =>
              updatePrefs((p) => ({
                ...p,
                viewingWho: (1 - p.viewingWho) as 0 | 1,
              }))
            }
          >
            ⇄ {prefs().viewingWho === 0 ? "先手下" : "后手下"}
          </button>

          <button
            type="button"
            class="wb-icon-btn"
            title="快速搜索跳转 (Ctrl+K / /)"
            onClick={() => setQuickSwitcherOpen(true)}
          >
            🔍
          </button>

          <button
            type="button"
            class="wb-btn"
            classList={{ "wb-btn--active": rightOpen() }}
            title="展开/收起右侧辅助抽屉 (I)"
            onClick={() => setRightOpen((o) => !o)}
          >
            ◫ 辅助
          </button>

          <button
            type="button"
            class="wb-btn"
            title="返回首页"
            onClick={() => props.onBackHome()}
          >
            首页
          </button>
        </div>
      </header>

      {/* 主舞台：默认浮层抽屉，不挤占棋盘空间；也可按需固定 */}
      <div class="wb-stage">
        <Show
          when={
            (leftOpen() && !prefs().leftPinned) ||
            (rightOpen() && !prefs().rightPinned)
          }
        >
          <div
            class="wb-overlay-backdrop"
            onClick={() => {
              if (!prefs().leftPinned) setLeftOpen(false);
              if (!prefs().rightPinned) setRightOpen(false);
            }}
          />
        </Show>

        <Show when={leftOpen()}>
          <aside
            class="wb-drawer wb-drawer--left"
            classList={{ "wb-drawer--pinned": prefs().leftPinned }}
            style={{ width: `${prefs().leftWidth}px` }}
          >
            <div class="wb-drawer-head">
              <span class="wb-drawer-title">目录与对局队列</span>
              <div class="wb-drawer-actions">
                <Show when={sourceMode() === "local"}>
                  <button
                    type="button"
                    class="wb-btn"
                    title="从本地任意目录手动导入文件夹"
                    onClick={() => void handleOpenBrowserFolder()}
                  >
                    📂 外部目录
                  </button>
                </Show>
                <button
                  type="button"
                  class="wb-icon-btn"
                  classList={{ "wb-icon-btn--on": prefs().leftPinned }}
                  title={
                    prefs().leftPinned
                      ? "取消固定（改为浮层抽屉，还给棋盘最大宽度）"
                      : "固定左侧栏"
                  }
                  onClick={() =>
                    updatePrefs((p) => ({ ...p, leftPinned: !p.leftPinned }))
                  }
                >
                  📌
                </button>
                <button
                  type="button"
                  class="wb-icon-btn"
                  title="收起左侧栏 (L)"
                  onClick={() => setLeftOpen(false)}
                >
                  ✕
                </button>
              </div>
            </div>

            <div class="wb-left-split">
              <div class="wb-left-tree-pane">
                <ReplayFolderTree
                  rootId={sourceMode() === "local" ? rootId() : "browser"}
                  currentDir={currentDir()}
                  showIgnored={prefs().showIgnoredDirs}
                  pinnedDirs={prefs().pinnedDirs}
                  refreshToken={treeRefreshToken()}
                  loadChildren={loadTreeChildren}
                  onSelectDir={(dir) => void loadScopeDir(dir, false)}
                  onTogglePinDir={(dir) =>
                    updatePrefs((p) => ({
                      ...p,
                      pinnedDirs: p.pinnedDirs.includes(dir)
                        ? p.pinnedDirs.filter((d) => d !== dir)
                        : [dir, ...p.pinnedDirs],
                    }))
                  }
                  onToggleShowIgnored={() =>
                    updatePrefs((p) => ({
                      ...p,
                      showIgnoredDirs: !p.showIgnoredDirs,
                    }))
                  }
                  onRefresh={() => {
                    setTreeRefreshToken((t) => t + 1);
                    if (currentDir() !== "") {
                      void loadScopeDir(currentDir(), true);
                    }
                  }}
                />
              </div>

              <div class="wb-left-queue-pane">
                <Show when={sourceMode() === "local" && currentDir() === "" && items().length === 0}>
                  <div class="wb-root-scan-prompt">
                    <div>当前位于根目录（约 30 万文件）。请先在上方选一个实验目录。</div>
                    <button
                      type="button"
                      class="wb-btn"
                      onClick={() => void loadScopeDir("", true)}
                    >
                      仍要扫描前 5000 局
                    </button>
                  </div>
                </Show>

                <Show when={scanError()}>
                  {(err) => <div class="wb-tree-error">{err()}</div>}
                </Show>

                <ReplayVirtualQueue
                  items={items()}
                  scopeDir={currentDir()}
                  activePath={activePath()}
                  scanning={scanning()}
                  truncated={scanTruncated()}
                  metas={metas()}
                  annotations={annotations()}
                  cachedSteps={cachedSteps()}
                  cachedLabels={cachedLabels()}
                  onSelectPath={(path) => selectMatch(path, true)}
                  onFilteredPathsChange={setFilteredPaths}
                  onRequestMeta={(paths) => void handleRequestMeta(paths)}
                  onToggleStar={(path, e) => {
                    e.stopPropagation();
                    toggleStarFor(path);
                  }}
                />
              </div>
            </div>

            <div
              class="wb-resize-handle wb-resize-handle--right"
              onMouseDown={startResizeLeft}
              title="拖拽调整左侧栏宽度"
            />
          </aside>
        </Show>

        <main class="wb-board-stage">
          <Show when={toastText()}>
            {(msg) => <div class="wb-toast">{msg()}</div>}
          </Show>

          <Show
            when={activeFrame()}
            fallback={
              <div class="wb-stage-placeholder">
                <Show
                  when={activePath()}
                  fallback={
                    <div class="wb-stage-empty">
                      <div class="wb-stage-empty-title">
                        请选择一个实验目录与对局
                      </div>
                      <div class="wb-stage-empty-sub">
                        快捷键：L 开关目录队列 · I 开关右侧辅助栏 · J/K 切局 · Z 禅模式
                      </div>
                      <Show when={!leftOpen()}>
                        <button
                          type="button"
                          class="wb-btn wb-btn--active"
                          onClick={() => setLeftOpen(true)}
                        >
                          ☰ 打开目录与对局队列
                        </button>
                      </Show>
                    </div>
                  }
                >
                  {(path) => (
                    <div class="wb-stage-empty">
                      {activeParsed()?.error
                        ? `日志读取失败：${activeParsed()?.error}`
                        : `正在读取 ${path()} …`}
                    </div>
                  )}
                </Show>
              </div>
            }
          >
            {(current) => (
              <StandaloneChessboard
                class="grayscale"
                autoHeight={false}
                who={prefs().viewingWho}
                state={current().state}
                previousState={current().previousState}
                mutations={current().mutations}
                history={current().history}
                spectatorMode={prefs().spectating}
                opp={prefs().spectating ? SPECTATOR_OPP : null}
                myPlayerInfo={{ name: labelOf(prefs().viewingWho) }}
                oppPlayerInfo={{
                  name: labelOf(prefs().viewingWho === 0 ? 1 : 0),
                }}
                assetsManager={LOCAL_ASSETS_MANAGER}
              />
            )}
          </Show>
        </main>

        <ReplayRightDrawer
          open={rightOpen()}
          pinned={prefs().rightPinned}
          width={prefs().rightWidth}
          tab={rightTab()}
          logs={activeLogs()}
          timeline={activeTimeline()}
          stepIndex={stepIndex()}
          activePath={activePath()}
          traceLoading={traceLoading()}
          traceDetail={traceDetail()}
          annotation={activeAnnotation()}
          autoAdvanceOnTag={prefs().autoAdvanceOnTag}
          autoNextOnPlayEnd={prefs().autoNextOnPlayEnd}
          onChangeTab={setRightTab}
          onTogglePin={() =>
            updatePrefs((p) => ({ ...p, rightPinned: !p.rightPinned }))
          }
          onClose={() => setRightOpen(false)}
          onSeek={seek}
          onToggleStar={() => {
            const p = activePath();
            if (p) toggleStarFor(p);
          }}
          onSetTag={(tag) => {
            const p = activePath();
            if (p) setTagFor(p, tag);
          }}
          onSetNote={(note) => {
            const p = activePath();
            if (p) {
              updateAnnotation(p, (prev) => ({ ...prev, note }));
            }
          }}
          onToggleRead={() => {
            const p = activePath();
            if (p) {
              updateAnnotation(p, (prev) => ({ ...prev, read: !prev.read }));
            }
          }}
          onToggleAutoAdvance={() =>
            updatePrefs((p) => ({
              ...p,
              autoAdvanceOnTag: !p.autoAdvanceOnTag,
            }))
          }
          onToggleAutoNextOnPlayEnd={() =>
            updatePrefs((p) => ({
              ...p,
              autoNextOnPlayEnd: !p.autoNextOnPlayEnd,
            }))
          }
          onExportJson={() =>
            exportReviewsAsJson(items(), annotations(), metas())
          }
          onExportCsv={() =>
            exportReviewsAsCsv(items(), annotations(), metas())
          }
          onExportCurrentLog={exportCurrentLog}
        />
      </div>

      {/* 紧凑底部导航条 */}
      <ReplayCompactNav
        logs={activeLogs()}
        timeline={activeTimeline()}
        stepIndex={stepIndex()}
        queuePos={queuePosition()}
        queueTotal={activeItemsList().length}
        playing={playing()}
        stepDelayMs={prefs().stepDelayMs}
        minStepMs={MIN_STEP_MS}
        maxStepMs={MAX_STEP_MS}
        starred={Boolean(activeAnnotation().starred)}
        tag={activeAnnotation().tag ?? ""}
        onSeek={seek}
        onPrevGame={() => stepByMatch(-1)}
        onNextGame={() => stepByMatch(1)}
        onOpenQuickSwitcher={() => setQuickSwitcherOpen(true)}
        onTogglePlay={togglePlay}
        onAdjustSpeed={adjustSpeed}
        onToggleStar={() => {
          const p = activePath();
          if (p) toggleStarFor(p);
        }}
        onSetTag={(tag) => {
          const p = activePath();
          if (p) setTagFor(p, tag);
        }}
      />

      <ReplayQuickSwitcher
        open={quickSwitcherOpen()}
        items={items()}
        scopeDir={currentDir()}
        metas={metas()}
        annotations={annotations()}
        onSelect={(path) => selectMatch(path, true)}
        onClose={() => setQuickSwitcherOpen(false)}
      />
    </div>
  );
}
