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
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const preloadPath = fileURLToPath(new URL("./node.js", import.meta.url));

test("preload installs __name before tsx and transpiles a named class", () => {
  const source = readFileSync(preloadPath, "utf8");
  const polyfillAt = source.indexOf("globalThis.__name");
  const tsxAt = source.indexOf('await import("tsx")');
  assert.ok(polyfillAt >= 0 && tsxAt > polyfillAt, "tsx must load after the polyfill assignment");
  assert.equal(source.includes('import "tsx";'), false, "static tsx import would be hoisted");

  const dir = mkdtempSync(join(tmpdir(), "gi-tcg-preload-"));
  try {
    const fixture = join(dir, "fixture.ts");
    writeFileSync(fixture, `
class Base {}
function makeMixed() {
  class Mixed extends Base {}
  return Mixed;
}
const Mixed = makeMixed();
if (Mixed.name !== "Mixed") throw new Error("class name was not preserved");
console.log("preload-ok");
`, "utf8");
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(preloadPath).href, fixture], {
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "development" },
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stdout, /preload-ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
