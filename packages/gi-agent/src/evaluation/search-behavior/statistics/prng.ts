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

/**
 * statistics 层的确定性伪随机数。
 *
 * 为什么自带一份而不 import `learning/attribution/potential.ts`：evaluation 层
 * 不应该依赖 learning 层的内部工具（那条依赖一旦反向变化就会成环），
 * 而这两个函数是 20 行的纯函数。算法与仓库既有实现一致：
 * FNV-1a 32 位字符串哈希 + mulberry32。
 *
 * 重采样必须可复现：同一 `seedKey` 在任何机器、任何 Node 版本上都产生同一
 * 索引序列，因此 bootstrap 区间与"共同重采样索引"的指纹可审计。
 */

/** FNV-1a 32 位哈希。 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** mulberry32 PRNG：返回 [0, 1) 上的确定性序列。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
