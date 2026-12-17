// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 实验传输件：请求体的严格 UTF-8 原始字节累积与解码。
//
// 背景（route-discovery-crossdeck-audit-12/live）：桥用 body += chunk 把每个 socket
// chunk 单独 toString()。当一个 chunk 边界落在多字节 UTF-8 字符内部时，该字符的每个
// 字节各自解成一个 U+FFFD，JSON 请求体因此与 native 实际发出的字节不再相等；闸门
// 只是「两次输入是否相等」，无法区分「输入不同」与「传输损坏」。
//
// 本模块的唯一口径：
//   * 累积 Buffer（绝不逐 chunk 解码），一次 Buffer.concat 后再解码；
//   * 解码用 TextDecoder('utf-8', { fatal: true })，非法字节序列直接抛错（不静默替换）；
//   * 解码后再 re-encode 并与原始字节逐字节比对（BOM / 任何非保真变换都判失败）；
//   * 同时给出原始请求体的 sha256 与字节数（bytes 与 sha256 永远按原始字节计算），
//     使「输入不同」与「传输损坏」在证据上可区分；
//   * 只接受字节块（Buffer / Uint8Array / ArrayBuffer）；收到 string 直接拒绝，因为那
//     意味着上游已经解码过，本模块无法再证明它等于原始字节。
//
// 复用方式（批次入口放在 gitignored 的 output/ 下时，引用本文件而不是复制一份）：
//   import { readRawBody, createRawBodyCollector, parsePromptSidecar, verifySidecarEqualsFirstCall }
//     from '../../../../scripts/experiment-transport/raw-body.mjs'
//
// 纯测试：node --test packages/gi-agent/scripts/experiment-transport/raw-body.test.mjs

import { createHash } from 'node:crypto'

export const MAX_RAW_BODY_BYTES = 50 * 1024 * 1024

/** 证据里记录的解码口径；改动实现时同步改这个字符串，避免新旧读数被混在一起比较。 */
export const STRICT_UTF8_MODE = 'utf-8-strict/Buffer.concat+roundtrip'

export const PROMPT_SIDECAR = Object.freeze({
  systemMarker: '# SYSTEM\n\n',
  userMarker: '# USER（首轮）\n\n',
  separator: '\n\n',
  terminator: '\n',
})

/** @param {Buffer|Uint8Array|ArrayBuffer} buffer */
export const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex')

export class RawBodyError extends Error {
  constructor(message, detail = {}) {
    const { code = 'RAW_BODY_ERROR', rawBytes, bytes, rawSha256, sha256, chunkCount = 0, chunkBytes = [], cause = null, ...rest } = detail
    super(message, cause === null ? undefined : { cause })
    this.name = 'RawBodyError'
    this.code = code
    // 证据字段同时接受摘要形态（bytes/sha256）与错误形态（rawBytes/rawSha256）。
    this.rawBytes = rawBytes ?? bytes ?? 0
    this.rawSha256 = rawSha256 ?? sha256 ?? null
    this.chunkCount = chunkCount
    this.chunkBytes = [...chunkBytes]
    // 保留额外证据（maxBytes / offendingChunkBytes / mode / label 等），不丢诊断信息。
    for (const [key, value] of Object.entries(rest)) {
      if (!(key in this)) this[key] = value
    }
  }
}

export class BodyTooLargeError extends RawBodyError {
  constructor(message, detail) {
    super(message, { ...detail, code: 'BODY_TOO_LARGE' })
    this.name = 'BodyTooLargeError'
  }
}

export class InvalidUtf8Error extends RawBodyError {
  constructor(message, detail) {
    super(message, { ...detail, code: 'INVALID_UTF8' })
    this.name = 'InvalidUtf8Error'
  }
}

export class NonByteChunkError extends RawBodyError {
  constructor(message, detail) {
    super(message, { ...detail, code: 'NON_BYTE_CHUNK' })
    this.name = 'NonByteChunkError'
  }
}

/** 把字节块转成 Buffer；string 视为「上游已经解码」，拒绝而不是再编码一次。 */
export function asByteBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk)
  if (typeof chunk === 'string') {
    throw new NonByteChunkError(
      'received a string chunk; the caller already decoded bytes, so byte equality cannot be proven (pass Buffers)',
      { rawBytes: Buffer.byteLength(chunk, 'utf8'), rawSha256: sha256Hex(Buffer.from(chunk, 'utf8')) },
    )
  }
  throw new NonByteChunkError(`unsupported chunk type: ${Object.prototype.toString.call(chunk)}`)
}

/** 统计解码文本里 U+FFFD 的个数（严格解码不会新增；真实文本里可能有，只作读数）。 */
export const countReplacementChars = (text) => {
  let n = 0
  for (const ch of text) if (ch === '\uFFFD') n += 1
  return n
}

/**
 * 严格解码一份完整的原始字节。
 * 失败时抛出 InvalidUtf8Error，并携带原始字节的 bytes/sha256，便于留证。
 */
export function decodeUtf8Strict(buffer, { label = 'body', rawSha256 = null } = {}) {
  const raw = asByteBuffer(buffer)
  const digest = rawSha256 ?? sha256Hex(raw)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let text
  try {
    text = decoder.decode(raw)
  } catch (cause) {
    throw new InvalidUtf8Error(`${label}: invalid UTF-8 byte sequence`, {
      rawBytes: raw.length, rawSha256: digest, cause,
    })
  }
  const reencoded = Buffer.from(text, 'utf8')
  if (!reencoded.equals(raw)) {
    throw new InvalidUtf8Error(
      `${label}: UTF-8 decode is not byte-faithful (re-encoded ${reencoded.length} bytes != raw ${raw.length} bytes)`,
      { rawBytes: raw.length, rawSha256: digest },
    )
  }
  return text
}

/** 一份原始字节的摘要（只按字节算，不解码）。 */
export function summarizeRawBody(buffer, { chunkBytes = null } = {}) {
  const raw = asByteBuffer(buffer)
  const sizes = chunkBytes === null ? [raw.length] : [...chunkBytes]
  return {
    mode: STRICT_UTF8_MODE,
    bytes: raw.length,
    sha256: sha256Hex(raw),
    chunkCount: sizes.length,
    chunkBytes: sizes,
  }
}

/**
 * 流式收集原始请求体：只存 Buffer，不逐块解码。
 *
 * @param {{maxBytes?: number, label?: string}} [opts]
 */
export function createRawBodyCollector({ maxBytes = MAX_RAW_BODY_BYTES, label = 'body' } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError(`maxBytes must be a positive integer, got ${maxBytes}`)
  const chunks = []
  const chunkBytes = []
  let bytes = 0
  let overflowed = false
  let finished = false

  const summary = () => {
    const buffer = Buffer.concat(chunks, bytes)
    return {
      mode: STRICT_UTF8_MODE,
      label,
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      chunkCount: chunkBytes.length,
      chunkBytes: [...chunkBytes],
    }
  }

  const push = (chunk) => {
    if (finished) throw new RawBodyError(`${label}: collector already finished`, summary())
    const part = asByteBuffer(chunk)
    if (overflowed) return
    if (bytes + part.length > maxBytes) {
      overflowed = true
      const detail = { ...summary(), maxBytes, offendingChunkBytes: part.length }
      throw new BodyTooLargeError(`${label}: raw body exceeds ${maxBytes} bytes (got at least ${bytes + part.length})`, detail)
    }
    chunks.push(part)
    chunkBytes.push(part.length)
    bytes += part.length
  }

  const finish = () => {
    if (finished) throw new RawBodyError(`${label}: collector already finished`, summary())
    finished = true
    if (overflowed) {
      throw new BodyTooLargeError(`${label}: raw body exceeds ${maxBytes} bytes`, { ...summary(), maxBytes })
    }
    const buffer = Buffer.concat(chunks, bytes)
    const digest = sha256Hex(buffer)
    const summaryNow = { mode: STRICT_UTF8_MODE, label, bytes: buffer.length, sha256: digest, chunkCount: chunkBytes.length, chunkBytes: [...chunkBytes] }
    if (buffer.length === 0) {
      throw new InvalidUtf8Error(`${label}: empty body`, summaryNow)
    }
    const text = decodeUtf8Strict(buffer, { label, rawSha256: digest })
    const textBytes = Buffer.byteLength(text, 'utf8')
    return {
      ...summaryNow,
      text,
      textBytes,
      textSha256: sha256Hex(Buffer.from(text, 'utf8')),
      replacementChars: countReplacementChars(text),
      strict: true,
    }
  }

  return {
    push,
    finish,
    summary,
    get bytes() { return bytes },
    get chunkCount() { return chunkBytes.length },
    get overflowed() { return overflowed },
  }
}

/** 读取一个可迭代的字节流（http.IncomingMessage 等），严格解码并返回证据。 */
export async function readRawBody(stream, opts = {}) {
  const collector = createRawBodyCollector(opts)
  for await (const chunk of stream) collector.push(chunk)
  return collector.finish()
}

/** 由 system 与首轮 user 生成 native prompt 侧档的精确文本。 */
export function renderPromptSidecar(system, firstUser) {
  if (typeof system !== 'string' || typeof firstUser !== 'string') {
    throw new TypeError('renderPromptSidecar requires two strings')
  }
  return `${PROMPT_SIDECAR.systemMarker}${system}${PROMPT_SIDECAR.separator}${PROMPT_SIDECAR.userMarker}${firstUser}${PROMPT_SIDECAR.terminator}`
}

/**
 * 解析 native prompt 侧档（`# SYSTEM\n\n<system>\n\n# USER（首轮）\n\n<user>\n`）。
 * 只接受唯一一个 USER 标记；返回原文与两段内容。
 */
export function parsePromptSidecar(text) {
  if (typeof text !== 'string') return { ok: false, error: 'sidecar is not a string' }
  const { systemMarker, userMarker, separator, terminator } = PROMPT_SIDECAR
  if (!text.startsWith(systemMarker)) return { ok: false, error: `sidecar does not start with ${JSON.stringify(systemMarker)}` }
  if (!text.endsWith(terminator)) return { ok: false, error: 'sidecar does not end with a single newline' }
  const first = text.indexOf(userMarker)
  if (first < 0) return { ok: false, error: `sidecar has no ${JSON.stringify(userMarker)} marker` }
  if (text.indexOf(userMarker, first + 1) >= 0) return { ok: false, error: 'sidecar has more than one USER marker' }
  if (first < separator.length || text.slice(first - separator.length, first) !== separator) {
    return { ok: false, error: 'sidecar is missing the blank line before the USER marker' }
  }
  const system = text.slice(systemMarker.length, first - separator.length)
  const firstUser = text.slice(first + userMarker.length, text.length - terminator.length)
  return {
    ok: true,
    system,
    firstUser,
    systemBytes: Buffer.byteLength(system, 'utf8'),
    userBytes: Buffer.byteLength(firstUser, 'utf8'),
    sidecarBytes: Buffer.byteLength(text, 'utf8'),
    sidecarSha256: sha256Hex(Buffer.from(text, 'utf8')),
    systemSha256: sha256Hex(Buffer.from(system, 'utf8')),
    userSha256: sha256Hex(Buffer.from(firstUser, 'utf8')),
  }
}

/**
 * 核对 native 侧档是否逐字等于首轮请求的 [system, user]。
 * 这是「首轮输入 = 侧档」的唯一判据；任何格式或内容差异都返回 ok:false。
 */
export function verifySidecarEqualsFirstCall(sidecarText, { system, firstUser }) {
  const parsed = parsePromptSidecar(sidecarText)
  if (!parsed.ok) return { ...parsed, ok: false, systemMatches: false, userMatches: false }
  const systemMatches = parsed.system === system
  const userMatches = parsed.firstUser === firstUser
  return {
    ...parsed,
    ok: systemMatches && userMatches,
    systemMatches,
    userMatches,
    renderedEqualsSidecar: renderPromptSidecar(parsed.system, parsed.firstUser) === sidecarText,
    expectedSystemBytes: Buffer.byteLength(system, 'utf8'),
    expectedUserBytes: Buffer.byteLength(firstUser, 'utf8'),
    expectedSystemSha256: sha256Hex(Buffer.from(system, 'utf8')),
    expectedUserSha256: sha256Hex(Buffer.from(firstUser, 'utf8')),
  }
}
