// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 纯离线测试：严格 UTF-8 原始字节累积/解码 + prompt 侧档解析。
// 运行：node --test packages/gi-agent/scripts/experiment-transport/raw-body.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  MAX_RAW_BODY_BYTES,
  STRICT_UTF8_MODE,
  RawBodyError,
  InvalidUtf8Error,
  NonByteChunkError,
  BodyTooLargeError,
  createRawBodyCollector,
  readRawBody,
  decodeUtf8Strict,
  summarizeRawBody,
  renderPromptSidecar,
  parsePromptSidecar,
  verifySidecarEqualsFirstCall,
  sha256Hex,
} from './raw-body.mjs'

const SAMPLE = '水八 vs 红牛：理之律者，旅行者🜁，e\u0301，漢字。'
const SAMPLE_BYTES = Buffer.from(SAMPLE, 'utf8')

test('strict decode is byte-faithful at every two-chunk split (including inside multi-byte chars)', () => {
  assert.ok(SAMPLE_BYTES.length > 20)
  for (let cut = 1; cut < SAMPLE_BYTES.length; cut++) {
    const chunks = [SAMPLE_BYTES.subarray(0, cut), SAMPLE_BYTES.subarray(cut)]
    const collector = createRawBodyCollector({ label: `split-${cut}` })
    for (const chunk of chunks) collector.push(chunk)
    const got = collector.finish()
    assert.equal(got.text, SAMPLE, `split at byte ${cut}`)
    assert.equal(got.bytes, SAMPLE_BYTES.length)
    assert.equal(got.sha256, sha256Hex(SAMPLE_BYTES))
    assert.equal(got.textSha256, sha256Hex(SAMPLE_BYTES))
    assert.equal(got.textBytes, SAMPLE_BYTES.length)
    assert.equal(got.chunkCount, 2)
    assert.deepEqual(got.chunkBytes, [cut, SAMPLE_BYTES.length - cut])
    assert.equal(got.strict, true)
    assert.equal(got.mode, STRICT_UTF8_MODE)
    assert.equal(got.replacementChars, 0)
  }
})

test('strict decode survives many small chunks', () => {
  const collector = createRawBodyCollector()
  const chunks = []
  for (let i = 0; i < SAMPLE_BYTES.length; i += 2) chunks.push(SAMPLE_BYTES.subarray(i, i + 2))
  for (const chunk of chunks) collector.push(chunk)
  const got = collector.finish()
  assert.equal(got.text, SAMPLE)
  assert.equal(got.sha256, sha256Hex(SAMPLE_BYTES))
  assert.equal(got.chunkCount, chunks.length)
  assert.deepEqual(got.chunkBytes, chunks.map((c) => c.length))
  assert.equal(summarizeRawBody(SAMPLE_BYTES).sha256, got.sha256)
})

test('readRawBody consumes an async iterable without decoding per chunk', async () => {
  const cuts = [1, 4, 9, 17, SAMPLE_BYTES.length]
  const chunks = []
  for (let i = 0; i < cuts.length; i++) {
    const from = i === 0 ? 0 : cuts[i - 1]
    chunks.push(SAMPLE_BYTES.subarray(from, cuts[i]))
  }
  const got = await readRawBody(Readable.from(chunks), { label: 'iterable' })
  assert.equal(got.text, SAMPLE)
  assert.equal(got.sha256, sha256Hex(SAMPLE_BYTES))
  assert.equal(got.chunkCount, chunks.length)
})

test('invalid UTF-8 fails closed and keeps the raw byte evidence', () => {
  const truncated = Buffer.from([0xe7, 0x90]) // first two bytes of 理 (U+7406)
  const expectedSha = sha256Hex(truncated)
  assert.throws(() => decodeUtf8Strict(truncated), (e) => {
    assert.ok(e instanceof InvalidUtf8Error)
    assert.equal(e.code, 'INVALID_UTF8')
    assert.equal(e.rawBytes, 2)
    assert.equal(e.rawSha256, expectedSha)
    return true
  })
  const collector = createRawBodyCollector()
  collector.push(truncated.subarray(0, 1))
  collector.push(truncated.subarray(1))
  assert.throws(() => collector.finish(), (e) => {
    assert.ok(e instanceof RawBodyError)
    assert.equal(e.rawBytes, 2)
    assert.equal(e.rawSha256, expectedSha)
    return true
  })
  // 孤立的 continuation byte 同样拒绝
  assert.throws(() => decodeUtf8Strict(Buffer.from([0x80])), /invalid UTF-8/)
})

test('U+FFFD that is actually encoded is preserved (not conflated with corrupt bytes)', () => {
  const bytes = Buffer.from('a\uFFFDb', 'utf8')
  const text = decodeUtf8Strict(bytes)
  assert.equal(text, 'a\uFFFDb')
  const got = createRawBodyCollector()
  got.push(bytes)
  assert.equal(got.finish().replacementChars, 1)
})

test('UTF-8 BOM is kept, so re-encode equals the raw bytes', () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x', 'utf8')])
  const text = decodeUtf8Strict(bytes)
  assert.equal(text, '\uFEFFx')
  assert.deepEqual(Buffer.from(text, 'utf8'), bytes)
})

test('string chunks are rejected (an upstream decode would make byte equality unprovable)', () => {
  const collector = createRawBodyCollector()
  assert.throws(() => collector.push('水八'), (e) => {
    assert.ok(e instanceof NonByteChunkError)
    assert.equal(e.code, 'NON_BYTE_CHUNK')
    return true
  })
  assert.throws(() => createRawBodyCollector().push(42), NonByteChunkError)
})

test('body cap fails closed with partial byte evidence', () => {
  const collector = createRawBodyCollector({ maxBytes: 5 })
  collector.push(Buffer.from('abc'))
  assert.throws(() => collector.push(Buffer.from('def')), (e) => {
    assert.ok(e instanceof BodyTooLargeError)
    assert.equal(e.code, 'BODY_TOO_LARGE')
    assert.equal(e.rawBytes, 3)
    assert.equal(e.chunkCount, 1)
    assert.equal(e.offendingChunkBytes, 3)
    return true
  })
  assert.equal(collector.overflowed, true)
  assert.throws(() => collector.finish(), BodyTooLargeError)
  assert.equal(MAX_RAW_BODY_BYTES, 50 * 1024 * 1024)
})

test('collector rejects pushes after finish and empty bodies', () => {
  const collector = createRawBodyCollector()
  collector.push(Buffer.from('{}'))
  collector.finish()
  assert.throws(() => collector.push(Buffer.from('x')), RawBodyError)
  assert.throws(() => createRawBodyCollector().finish(), InvalidUtf8Error)
})

test('prompt sidecar round-trips byte-for-byte', () => {
  const system = '你是作者。\n规则：不要编造。\n'
  const firstUser = '己方牌组：水八（A0…）。\n【首轮】只需提交 route_compare。'
  const text = renderPromptSidecar(system, firstUser)
  const parsed = parsePromptSidecar(text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.system, system)
  assert.equal(parsed.firstUser, firstUser)
  assert.equal(parsed.systemSha256, sha256Hex(Buffer.from(system, 'utf8')))
  assert.equal(parsed.userSha256, sha256Hex(Buffer.from(firstUser, 'utf8')))
  assert.equal(Buffer.byteLength(text, 'utf8'), parsed.sidecarBytes)
  const verified = verifySidecarEqualsFirstCall(text, { system, firstUser })
  assert.equal(verified.ok, true)
  assert.equal(verified.systemMatches, true)
  assert.equal(verified.userMatches, true)
  assert.equal(verified.renderedEqualsSidecar, true)
})

test('sidecar verification catches any content or framing drift', () => {
  const system = 'S 水八'
  const firstUser = 'U 红牛'
  const text = renderPromptSidecar(system, firstUser)

  assert.equal(verifySidecarEqualsFirstCall(text, { system: `${system} `, firstUser }).ok, false)
  assert.equal(verifySidecarEqualsFirstCall(text, { system, firstUser: `${firstUser} ` }).ok, false)

  const extraNewline = `${text}\n`
  assert.equal(verifySidecarEqualsFirstCall(extraNewline, { system, firstUser }).ok, false)

  const missingBlankLine = text.replace('\n\n# USER（首轮）', '\n# USER（首轮）')
  assert.equal(parsePromptSidecar(missingBlankLine).ok, false)

  const doubleMarker = text.replace('# USER（首轮）\n\n', '# USER（首轮）\n\n# USER（首轮）\n\n')
  assert.equal(parsePromptSidecar(doubleMarker).ok, false)

  const noTerminator = text.slice(0, -1)
  assert.equal(parsePromptSidecar(noTerminator).ok, false)
})
