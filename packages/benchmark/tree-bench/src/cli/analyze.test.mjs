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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const benchmarkDir = fileURLToPath(new URL("../../../", import.meta.url));
const gnxPath = fileURLToPath(new URL("../../../../config/bin/gnx.mjs", import.meta.url));

test("analyze --generation filters before heatmap and spin-top calculations", () => {
  const dir = mkdtempSync(join(tmpdir(), "tree-bench-generation-"));
  try {
    const input = join(dir, "results.json");
    const out = join(dir, "out");
    writeFileSync(input, JSON.stringify([
      { p1: "m@r0", p2: "x@r0", winner: "p1", period: 0 },
      { p1: "m@r1", p2: "x@r1", winner: "p1", period: 1 },
      { p1: "m@r1", p2: "y@r1", winner: "p2", period: 1 },
      { p1: "m@r0", p2: "m@r1", winner: "p2", period: 1 },
    ]), "utf8");
    const result = spawnSync(process.execPath, [
      gnxPath,
      "tree-bench/src/cli/analyze.ts",
      "--input", input,
      "--out", out,
      "--bootstrap", "0",
      "--generation", "1",
    ], {
      cwd: benchmarkDir,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "development" },
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const heatmap = JSON.parse(readFileSync(join(out, "heatmap.json"), "utf8"));
    const spintop = JSON.parse(readFileSync(join(out, "spin-top.json"), "utf8"));
    assert.equal(heatmap.generation, 1);
    assert.equal(spintop.generation, 1);
    assert.equal(spintop.nGames, 2);
    assert.deepEqual(new Set(heatmap.agents), new Set(["m@r1", "x@r1", "y@r1"]));
    const x = heatmap.agents.indexOf("x@r1");
    const y = heatmap.agents.indexOf("y@r1");
    assert.equal(heatmap.gamesMatrix[x][y], 0);
    assert.equal(heatmap.winProbMatrix[x][y], 0.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
