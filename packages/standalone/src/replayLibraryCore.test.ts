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

import { describe, expect, test } from "bun:test";
import {
  compareNaturalPaths,
  formatCompactDisplayPath,
  isKnownReplayJsonName,
  isLikelyNonReplayJsonName,
  normalizeSafeRelativePath,
  parsePlanTraceDetail,
  parsePlanTraceSummary,
  shortenHashSegment,
  sniffReplayHeader,
} from "./replayLibraryCore";

describe("replayLibraryCore 文件识别与噪音过滤", () => {
  test("剔除非回放 JSON 噪音文件", () => {
    expect(isLikelyNonReplayJsonName("plan_trace.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("plan_trace.side1.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("plan_boundary_snapshots.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("plan.side0.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("checkpoint-g0.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("result-summary.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("replay-manifest.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("artifact-audit.v3-mental.json")).toBe(true);
    expect(isLikelyNonReplayJsonName("notes.txt")).toBe(true);
    expect(isLikelyNonReplayJsonName("game_state_log.json")).toBe(false);
    expect(isLikelyNonReplayJsonName("gameLog.json")).toBe(false);
    expect(isLikelyNonReplayJsonName("rf.h.146056.raiden.json")).toBe(false);
  });

  test("直接识别常见回放文件名", () => {
    expect(isKnownReplayJsonName("game_state_log.json")).toBe(true);
    expect(isKnownReplayJsonName("match_game_state_log_1.json")).toBe(true);
    expect(isKnownReplayJsonName("gameLog.json")).toBe(true);
    expect(isKnownReplayJsonName("custom_replay.json")).toBe(false);
  });

  test("通过前 512 字节嗅探回放格式", () => {
    expect(sniffReplayHeader('{"v":1,"store":{},"log":[]}')).toBe(true);
    expect(sniffReplayHeader('  \n{\n  "v": 2,\n  "log": []')).toBe(true);
    expect(sniffReplayHeader('{"version":"1","entries":[]}')).toBe(false);
    expect(sniffReplayHeader("[1, 2, 3]")).toBe(false);
  });
});

describe("路径安全校验与缩写显示", () => {
  test("阻止绝对路径与 .. 目录穿越", () => {
    expect(normalizeSafeRelativePath("")).toBe("");
    expect(normalizeSafeRelativePath(".")).toBe("");
    expect(normalizeSafeRelativePath("a\\b\\c")).toBe("a/b/c");
    expect(normalizeSafeRelativePath("../secret")).toBeNull();
    expect(normalizeSafeRelativePath("a/../../secret")).toBeNull();
    expect(normalizeSafeRelativePath("/etc/passwd")).toBeNull();
    expect(normalizeSafeRelativePath("C:\\Windows\\System32")).toBeNull();
  });

  test("长 hash 目录段缩写与紧凑显示路径", () => {
    const hash =
      "8650e1573fad402a900807b6dcad605a2a071747ef681805733d593cc9b48337";
    expect(shortenHashSegment(hash)).toBe("8650e157…");
    expect(shortenHashSegment("4356a324bbec50d9-pub-a")).toBe("4356a324…-pub-a");
    expect(shortenHashSegment("game-0001")).toBe("game-0001");

    const full = `v3-formal/out/v3-me-mental/g0/candidates/${hash}/quick/game-0001/game_state_log.json`;
    expect(formatCompactDisplayPath(full, "v3-formal/out/v3-me-mental/g0")).toBe(
      "candidates / 8650e157… / quick / game-0001",
    );
  });

  test("自然路径排序把 game-2 排在 game-10 前面", () => {
    const arr = ["game-10/log.json", "game-2/log.json", "game-1/log.json"];
    arr.sort(compareNaturalPaths);
    expect(arr).toEqual([
      "game-1/log.json",
      "game-2/log.json",
      "game-10/log.json",
    ]);
  });
});

describe("plan_trace 摘要解析", () => {
  test("安全解析合法 plan_trace 结构并容忍缺失字段", () => {
    const sample = {
      planId: "e081cdcb2656",
      seed: 881397761,
      side: 0,
      opponentPolicy: "heuristic",
      summary: {
        result: "loss",
        rounds: 6,
        coverage: 0.9268,
        actionFallbackRate: 0.1,
        decisionCounts: { total: 41, ruleMatched: 38, fallback: 3 },
        perMethod: {
          action: { total: 31, ruleMatched: 30, fallback: 1 },
        },
        perRuleHits: { "rule:a": 7, "rule:b": 2 },
        perRuleThenMiss: { "rule:c": 5 },
      },
      entries: [
        { round: 2, method: "action", fallback: false, chosenLabel: "A" },
        {
          round: 3,
          method: "action",
          fallback: true,
          reason: "no-rule",
          chosenLabel: "普通攻击",
        },
      ],
    };

    const meta = parsePlanTraceSummary(sample);
    expect(meta).toMatchObject({
      result: "loss",
      rounds: 6,
      seed: 881397761,
      planId: "e081cdcb2656",
      side: 0,
      fallbackCount: 3,
      totalDecisions: 41,
    });

    const detail = parsePlanTraceDetail(sample);
    expect(detail?.topRuleHits[0]).toEqual({ rule: "rule:a", count: 7 });
    expect(detail?.fallbacks).toHaveLength(1);
    expect(detail?.fallbacks[0]).toMatchObject({
      round: 3,
      method: "action",
      reason: "no-rule",
      chosenLabel: "普通攻击",
    });

    expect(parsePlanTraceSummary(null)).toBeNull();
    expect(parsePlanTraceSummary("bad")).toBeNull();
  });
});
