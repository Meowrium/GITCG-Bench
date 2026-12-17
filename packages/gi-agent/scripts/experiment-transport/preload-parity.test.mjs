// SPDX-License-Identifier: AGPL-3.0-or-later
// 离线子进程只运行探针，不运行 author；没有 --allow-net，包括无导入的负对照。

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  PINNED_ASSETS_IMPORT,
  PRELOAD_ORDER,
  preflightNodeOptions,
  authorNodeOptions,
  createExperimentPreload,
} from './preload.mjs'
import { PINNED_STATIC_DATA, sha256Hex, createPinnedFetch } from './pinned-assets-config.mjs'

const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'preload-parity-'))
after(() => tmp.remove())
const LOOPBACK = path.join(tmp.path, 'loopback-observer.mjs')
fs.writeFileSync(LOOPBACK, 'globalThis.loopbackSawPinned = globalThis.__experimentPinnedAssetsInstalled === true')
const fixture = Buffer.from('{"data":["离线样本"]}')
const fixtureFile = path.join(tmp.path, 'fixture.json')
fs.writeFileSync(fixtureFile, fixture)
const fixtureUrl = 'https://fixture.invalid/offline-snapshot'
const fixtureSha = sha256Hex(fixture)
const fixtureEnv = {
  EXPERIMENT_PINNED_ASSETS_FILE: fixtureFile,
  EXPERIMENT_PINNED_ASSETS_URL: fixtureUrl,
  EXPERIMENT_PINNED_ASSETS_SHA256: fixtureSha.toUpperCase(),
  EXPERIMENT_PINNED_ASSETS_BYTES: String(fixture.length),
}

const configModule = new URL('./pinned-assets-config.mjs', import.meta.url).href
const preloadModule = new URL('./preload.mjs', import.meta.url).href
// Read state only from the side-effect-free config module. Importing the --import entry here
// would install the wrapper under test and turn a missing constructor import into a false pass.
const PROBE = `
import { createHash } from 'node:crypto'
import { pinnedAssetsState as state } from ${JSON.stringify(configModule)}
if (process.permission.has('net')) throw new Error('probe requires network denial')
if (!state.installed) throw new Error('PRELOAD_PROBE_NOT_INSTALLED')
const res = await fetch(process.env.PROBE_URL)
const buf = Buffer.from(await res.arrayBuffer())
let forbidden = null
try { await fetch(process.env.PROBE_URL + '/other') } catch (e) { forbidden = e.code }
console.log(JSON.stringify({
  status: res.status, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'),
  file: state.filePath, url: state.url, forbidden, served: state.served,
  forbiddenAttempts: state.forbiddenAttempts.length, loopbackSawPinned: globalThis.loopbackSawPinned ?? null,
}))`

const child = (nodeOptions, script, env = {}) => {
  const childEnv = { ...process.env }
  for (const key of Object.keys(childEnv)) {
    if (/^(EXPERIMENT_PINNED_ASSETS_|NODE_OPTIONS$)/i.test(key)) delete childEnv[key]
  }
  const run = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', script], {
    env: { ...childEnv, ...env, NODE_OPTIONS: nodeOptions }, encoding: 'utf8', timeout: 30000,
  })
  if (run.error) throw run.error
  return run
}

const readResult = (run) => {
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout.trim())
}
const probe = (options, url, env) => child(options, PROBE, { ...env, PROBE_URL: url })
const build = (baseNodeOptions = '') => createExperimentPreload({ baseNodeOptions, loopbackFetch: LOOPBACK })

function checkBoth({ preflightNodeOptions: pre, authorNodeOptions: auth }, env, expected) {
  for (const [options, loopbackSawPinned] of [[pre, null], [auth, true]]) {
    const result = readResult(probe(options, expected.url, env))
    assert.deepEqual(result, {
      ...expected, status: 200, forbidden: 'PINNED_ASSETS_FETCH_FORBIDDEN',
      served: 1, forbiddenAttempts: 1, loopbackSawPinned,
    })
  }
}

test('without a pinned import the probe stops before fetch (no self-installation)', () => {
  const run = probe('', fixtureUrl, fixtureEnv)
  assert.equal(run.status, 1, run.stderr)
  assert.match(run.stderr, /Error: PRELOAD_PROBE_NOT_INSTALLED/)
  assert.equal(run.stdout, '')
})

test('reusing managed imports keeps pinned first and leaves loopback only in author', () => {
  const pinned = `--import=${PINNED_ASSETS_IMPORT}`
  const loop = `--import=${pathToFileURL(LOOPBACK).href}`
  const pre = preflightNodeOptions({ baseNodeOptions: '' })
  const auth = authorNodeOptions({ baseNodeOptions: '', loopbackFetch: LOOPBACK })
  assert.equal(pre, pinned)
  assert.equal(auth, `${pinned} ${loop}`)
  const bundle = build(`--trace-warnings ${loop} ${pinned} ${pinned} ${loop}`)
  assert.equal(bundle.preflightNodeOptions, `--trace-warnings ${pre}`)
  assert.equal(bundle.authorNodeOptions, `--trace-warnings ${auth}`)
  assert.deepEqual(bundle.manifest.order, PRELOAD_ORDER)
  assert.equal(bundle.manifest.pinnedAssets, PINNED_ASSETS_IMPORT)
  assert.equal(bundle.manifest.loopbackFetch, pathToFileURL(LOOPBACK).href)
  assert.throws(() => authorNodeOptions({ baseNodeOptions: '' }), /requires a loopbackFetch/)
})

test('fixture manifest, preflight and author agree on effective file, URL, bytes and digest', () => {
  const bundle = readResult(child('', `
    import { createExperimentPreload } from ${JSON.stringify(preloadModule)}
    console.log(JSON.stringify(createExperimentPreload({ loopbackFetch: ${JSON.stringify(LOOPBACK)} })))`, fixtureEnv))
  const expected = { file: fixtureFile, url: fixtureUrl, bytes: fixture.length, sha256: fixtureSha }
  const m = bundle.manifest
  assert.deepEqual({ file: m.pinnedAssetsFile, url: m.pinnedAssetsUrl, bytes: m.pinnedAssetsBytes, sha256: m.pinnedAssetsSha256 }, expected)
  checkBoth(bundle, fixtureEnv, expected)
})

const recordedFile = fileURLToPath(PINNED_STATIC_DATA.fileUrl)
test('recorded v6.3.0 CHS bytes in both children (requires local asset)', {
  skip: !fs.existsSync(recordedFile) && 'local .scratch/v630_chs_all.json absent; not downloaded',
}, () => {
  checkBoth(build(), {}, {
    file: recordedFile, url: PINNED_STATIC_DATA.url, bytes: 2259352,
    sha256: '3ec8a53b8833d42a46fefad2ae166dd1b37cf15af0a64bd2aa9b4c1f385c2be5',
  })
})

test('other static-data URLs do not call the original fetch', async () => {
  let originalCalls = 0
  const state = { served: 0, forbiddenAttempts: [] }
  const guarded = createPinnedFetch({
    snapshot: fixture, expectedUrl: fixtureUrl, state,
    originalFetch: async () => { originalCalls += 1 },
  })
  for (const url of [`${fixtureUrl}/other`, 'https://STATIC-DATA.PIOVIUM.ORG/other']) {
    await assert.rejects(() => guarded(url), { code: 'PINNED_ASSETS_FETCH_FORBIDDEN' })
  }
  const ok = await guarded(fixtureUrl)
  assert.equal(ok.status, 200)
  assert.equal(originalCalls, 0)
  assert.equal(state.served, 1)
  assert.equal(state.forbiddenAttempts.length, 2)
})

for (const [name, overrides, code] of [
  ['missing file', { FILE: path.join(tmp.path, 'missing.json') }, 'PINNED_ASSETS_MISSING'],
  ['wrong digest', { SHA256: '0'.repeat(64) }, 'PINNED_ASSETS_SHA_MISMATCH'],
  ['wrong byte count', { BYTES: String(fixture.length + 1) }, 'PINNED_ASSETS_SIZE_MISMATCH'],
  ['invalid byte count', { BYTES: 'not-a-size' }, 'PINNED_ASSETS_INVALID_BYTES'],
]) {
  test(`${name} fails before entrypoint`, () => {
    const env = { ...fixtureEnv }
    for (const [key, value] of Object.entries(overrides)) env[`EXPERIMENT_PINNED_ASSETS_${key}`] = value
    const run = child(preflightNodeOptions({ baseNodeOptions: '' }), 'console.log("entrypoint ran")', env)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, new RegExp(`\\[${code}\\]`))
    assert.equal(run.stdout, '')
  })
}
