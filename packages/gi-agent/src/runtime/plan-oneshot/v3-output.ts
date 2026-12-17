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

import { mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"

/** Reserve a fresh directory for a V3 stage and all of its sidecars. */
export async function reserveV3Output(path: string, kind: "file" | "directory"): Promise<void> {
  const directory = kind === "directory" ? resolve(path) : dirname(resolve(path))
  await mkdir(dirname(directory), { recursive: true })
  await mkdir(directory)
}
