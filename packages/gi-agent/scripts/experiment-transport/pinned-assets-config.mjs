// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 静态牌表固定快照：读取本地 v6.3.0 数据，校验 sha256，替换对 static-data.piovium.org 的 fetch。
//
// -13 的付费 author 进程在 native 建立首轮提示时失败：预检加了 pinned assets，付费 runner
// 没有加，native 去 https://static-data.piovium.org/api/v4/data/v6.3.0/CHS/all 取数据，
// 该地址返回 404，assets-manager 解构 { data } 得到 undefined，进程在首个 HTTP 请求前退出。
// 这里把“静态牌表只能来自固定快照”做成唯一实现：
//   1. 快照缺失、字节数不符或 sha256 不符时，在 import 阶段抛错，进程不启动；
//   2. 只服务精确匹配的快照 URL；同一 host 的其它 URL 一律抛 PINNED_ASSETS_FETCH_FORBIDDEN；
//   3. 不保留网络回退分支。需要新版本时提供新的快照与 sha，不允许静默联网。
//
// 本文件无副作用，供 preload.mjs 读取常量；真正安装 fetch 包装的是 pinned-assets.mjs。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const STATIC_DATA_HOST = 'static-data.piovium.org'

export const PINNED_STATIC_DATA = Object.freeze({
  host: STATIC_DATA_HOST,
  url: 'https://static-data.piovium.org/api/v4/data/v6.3.0/CHS/all',
  sha256: '3ec8a53b8833d42a46fefad2ae166dd1b37cf15af0a64bd2aa9b4c1f385c2be5',
  bytes: 2259352,
  fileUrl: new URL('../../../../.scratch/v630_chs_all.json', import.meta.url).href,
})

export class PinnedAssetsError extends Error {
  constructor(message, code) {
    super(`[${code}] ${message}`)
    this.name = 'PinnedAssetsError'
    this.code = code
  }
}

export const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex')

const filePathOf = (file) => {
  if (file instanceof URL) return fileURLToPath(file)
  const value = String(file)
  return value.startsWith('file:') ? fileURLToPath(value) : value
}

/**
 * 读取并校验固定快照。
 * @param {{file?: string|URL, sha256?: string, bytes?: number}} [opts]
 */
export function loadPinnedSnapshot({
  file = PINNED_STATIC_DATA.fileUrl,
  sha256 = PINNED_STATIC_DATA.sha256,
  bytes = PINNED_STATIC_DATA.bytes,
} = {}) {
  const filePath = filePathOf(file)
  if (!existsSync(filePath)) {
    throw new PinnedAssetsError(`pinned static data missing: ${filePath}`, 'PINNED_ASSETS_MISSING')
  }
  const buffer = readFileSync(filePath)
  if (buffer.length !== bytes) {
    throw new PinnedAssetsError(
      `pinned static data size mismatch: ${buffer.length} != ${bytes} (${filePath})`,
      'PINNED_ASSETS_SIZE_MISMATCH',
    )
  }
  const digest = sha256Hex(buffer)
  const expected = String(sha256).trim().toLowerCase()
  if (digest !== expected) {
    throw new PinnedAssetsError(
      `pinned static data sha256 mismatch: ${digest} != ${expected} (${filePath})`,
      'PINNED_ASSETS_SHA_MISMATCH',
    )
  }
  return { buffer, bytes: buffer.length, sha256: digest, filePath }
}

export const pinnedAssetsState = {
  installed: false,
  url: null,
  snapshotSha256: null,
  snapshotBytes: null,
  filePath: null,
  served: 0,
  forbiddenAttempts: [],
}

const targetOf = (input) => {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input && typeof input.url === 'string') return input.url
  return null
}

/**
 * 生成 fetch 包装。只服务 expectedUrl；同一 host 的其它 URL 直接抛错，不调用 originalFetch。
 * @param {{snapshot: Buffer, expectedUrl?: string, originalFetch?: typeof fetch, state?: typeof pinnedAssetsState}} opts
 */
export function createPinnedFetch({
  snapshot,
  expectedUrl = PINNED_STATIC_DATA.url,
  originalFetch = globalThis.fetch,
  state = pinnedAssetsState,
} = {}) {
  if (!Buffer.isBuffer(snapshot)) {
    throw new PinnedAssetsError('createPinnedFetch requires a Buffer snapshot', 'PINNED_ASSETS_BAD_SNAPSHOT')
  }
  const expectedHost = new URL(expectedUrl).hostname
  return async function pinnedFetch(input, init = undefined) {
    const target = targetOf(input)
    if (target === null) return originalFetch(input, init)
    const parsed = URL.parse(target)
    if (parsed?.hostname === expectedHost || parsed?.hostname === STATIC_DATA_HOST || target.includes(STATIC_DATA_HOST)) {
      const href = parsed?.href ?? target
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase()
      if (method !== 'GET') {
        state.forbiddenAttempts.push(`${method} ${href}`)
        throw new PinnedAssetsError(
          `static data fetch is forbidden (only GET of the pinned snapshot): ${method} ${href}`,
          'PINNED_ASSETS_FETCH_FORBIDDEN',
        )
      }
      if (href !== expectedUrl) {
        state.forbiddenAttempts.push(href)
        throw new PinnedAssetsError(
          `static data fetch is forbidden (only the pinned snapshot is served): ${href}`,
          'PINNED_ASSETS_FETCH_FORBIDDEN',
        )
      }
      state.served += 1
      return new Response(snapshot, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': String(snapshot.length),
        },
      })
    }
    return originalFetch(input, init)
  }
}

// Manifest and installer resolve the same expected inputs; resolving does not open the file or install fetch.
export function pinnedSnapshotConfig({
  url = process.env.EXPERIMENT_PINNED_ASSETS_URL ?? PINNED_STATIC_DATA.url,
  sha256 = process.env.EXPERIMENT_PINNED_ASSETS_SHA256 ?? PINNED_STATIC_DATA.sha256,
  bytes = Number(process.env.EXPERIMENT_PINNED_ASSETS_BYTES?.trim() || PINNED_STATIC_DATA.bytes),
  file = process.env.EXPERIMENT_PINNED_ASSETS_FILE ?? PINNED_STATIC_DATA.fileUrl,
} = {}) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new PinnedAssetsError(`invalid pinned static data size: ${bytes}`, 'PINNED_ASSETS_INVALID_BYTES')
  }
  return { url: new URL(url).href, sha256: String(sha256).trim().toLowerCase(), bytes, file: filePathOf(file) }
}

export function installPinnedAssets(opts = {}) {
  if (pinnedAssetsState.installed) return pinnedAssetsState
  const { url, sha256, bytes, file } = pinnedSnapshotConfig(opts)
  const snapshot = loadPinnedSnapshot({ file, sha256, bytes })
  const originalFetch = globalThis.fetch
  pinnedAssetsState.installed = true
  pinnedAssetsState.url = url
  pinnedAssetsState.snapshotSha256 = snapshot.sha256
  pinnedAssetsState.snapshotBytes = snapshot.bytes
  pinnedAssetsState.filePath = snapshot.filePath
  pinnedAssetsState.served = 0
  pinnedAssetsState.forbiddenAttempts = []
  globalThis.fetch = createPinnedFetch({
    snapshot: snapshot.buffer,
    expectedUrl: url,
    originalFetch,
    state: pinnedAssetsState,
  })
  globalThis.__experimentPinnedAssetsInstalled = true
  return pinnedAssetsState
}
