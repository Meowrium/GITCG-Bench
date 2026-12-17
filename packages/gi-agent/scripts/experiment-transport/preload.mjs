// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 实验批次预加载构造函数。preflight 与付费 runner 必须用同一组导入，避免 -13 的
// “预检带 pinned assets、付费 runner 不带”导致 native 在首个 HTTP 请求前失败。
//
// 顺序固定：pinned-assets 在前，loopback-fetch 在后。pinned-assets 会把静态牌表 fetch
// 截获在本地快照；loopback-fetch 只包裹 loopback URL，因此顺序不能反。

import { pathToFileURL } from 'node:url'
import { pinnedSnapshotConfig } from './pinned-assets-config.mjs'

export const PINNED_ASSETS_IMPORT = new URL('./pinned-assets.mjs', import.meta.url).href
export const PRELOAD_ORDER = Object.freeze(['pinned-assets', 'loopback-fetch'])

const toImportUrl = (spec) => {
  if (spec instanceof URL) return spec.href
  const value = String(spec)
  // Windows 盘符和 UNC 路径必须先按文件路径处理，否则 C: 会被当成 URL scheme。
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) return pathToFileURL(value).href
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value
  return pathToFileURL(value).href
}

const tokensOf = (value) => String(value ?? '').split(/\s+/).filter(Boolean)

/**
 * 生成 NODE_OPTIONS：保留已有的 token，按顺序追加 pinned-assets，再追加 loopback（可选），
 * 最后追加 extraImports；同一个 token 只出现一次。
 */
export function experimentNodeOptions({
  baseNodeOptions = process.env.NODE_OPTIONS ?? '',
  loopbackFetch = null,
  extraImports = [],
} = {}) {
  const imports = [PINNED_ASSETS_IMPORT]
  if (loopbackFetch !== null && loopbackFetch !== undefined && String(loopbackFetch) !== '') {
    imports.push(toImportUrl(loopbackFetch))
  }
  for (const extra of extraImports) imports.push(toImportUrl(extra))
  const managed = new Set(imports.map((url) => `--import=${url}`))
  return [...tokensOf(baseNodeOptions).filter((token) => !managed.has(token)), ...managed].join(' ')
}

/** 预检只需要 pinned-assets；不导入 loopback-fetch。 */
export function preflightNodeOptions({ loopbackFetch, baseNodeOptions = process.env.NODE_OPTIONS ?? '', ...opts } = {}) {
  // A reused author options string may already contain this batch's loopback preload.
  const loopToken = loopbackFetch ? `--import=${toImportUrl(loopbackFetch)}` : null
  return experimentNodeOptions({ ...opts, baseNodeOptions: tokensOf(baseNodeOptions).filter((t) => t !== loopToken).join(' ') })
}

/** 付费 runner 需要 pinned-assets + loopback-fetch；缺少 loopback 时直接报错。 */
export function authorNodeOptions({ loopbackFetch, ...opts } = {}) {
  if (loopbackFetch === null || loopbackFetch === undefined || String(loopbackFetch) === '') {
    throw new Error('authorNodeOptions requires a loopbackFetch module')
  }
  return experimentNodeOptions({ ...opts, loopbackFetch })
}

export function preloadManifest({ loopbackFetch = null } = {}) {
  const { url, sha256, bytes, file } = pinnedSnapshotConfig()
  return {
    order: PRELOAD_ORDER,
    pinnedAssets: PINNED_ASSETS_IMPORT,
    pinnedAssetsUrl: url,
    pinnedAssetsSha256: sha256,
    pinnedAssetsBytes: bytes,
    pinnedAssetsFile: file,
    loopbackFetch: loopbackFetch === null || loopbackFetch === undefined ? null : toImportUrl(loopbackFetch),
  }
}

/**
 * 一次构造出 preflight 与 author 两个列表；两者共享同一个 pinned-assets 导入。
 */
export function createExperimentPreload({ loopbackFetch, baseNodeOptions = process.env.NODE_OPTIONS ?? '' } = {}) {
  return {
    manifest: preloadManifest({ loopbackFetch }),
    preflightNodeOptions: preflightNodeOptions({ baseNodeOptions, loopbackFetch }),
    authorNodeOptions: authorNodeOptions({ baseNodeOptions, loopbackFetch }),
  }
}
