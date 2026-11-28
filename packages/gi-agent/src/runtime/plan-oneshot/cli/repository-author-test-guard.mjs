// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

// Test-only preload. Stop the real CLI at serialization, never call a transport.
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { createHash } from "node:crypto"
const isDotEnv = path => /(?:^|[\\/])\.env(?:\.[^\\/]*)?$/.test(String(path))
const exists = fs.existsSync
const read = fs.readFileSync
fs.existsSync = path => !isDotEnv(path) && exists(path)
fs.readFileSync = (path, ...args) => {
  if (isDotEnv(path)) throw Object.assign(new Error("dotenv disabled"), { code: "ENOENT" })
  return read(path, ...args)
}
syncBuiltinESMExports()
globalThis.fetch = (url, init) => {
  if (String(url) !== "https://offline.invalid/chat/completions" || init?.method !== "POST") process.exit(87)
  const { messages } = JSON.parse(init.body)
  if (messages.length !== 2 || messages[0].role !== "system" || messages[1].role !== "user") process.exit(88)
  const hash = s => createHash("sha256").update(s).digest("hex")
  fs.writeSync(1, `SERIALIZED ${hash(messages[0].content)} ${hash(messages[1].content)}\n`)
  process.exit(86)
}
