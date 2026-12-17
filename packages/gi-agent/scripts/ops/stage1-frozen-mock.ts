// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Socket, type AddressInfo } from 'node:net'
import { ARMS, POLICY, sha } from './stage1-frozen-design.js'

// Scope all Node network I/O in the standalone mock process to the one local listening port.
export function guardLoopback(baseUrl: string) {
  const origin = new URL(baseUrl)
  assert.equal(origin.hostname, '127.0.0.1'); assert.equal(origin.protocol, 'http:'); assert.ok(origin.port)
  const fetch = globalThis.fetch, connect = Socket.prototype.connect
  globalThis.fetch = (input, init) => {
    const href = input instanceof Request ? input.url : String(input)
    assert.equal(href, `${origin.origin}/chat/completions`, 'mock blocked nonlocal fetch')
    return fetch(input, { ...init, redirect: 'error' })
  }
  Socket.prototype.connect = function (this: Socket, ...raw: unknown[]) {
    const args = Array.isArray(raw[0]) ? raw[0] : raw
    const first = args[0]
    const ipc = typeof first === 'string' && !/^\d+$/.test(first) || (first?.path && !first.port)
    if (!ipc) {
      assert.equal(typeof first === 'object' ? first.host ?? first.hostname : args[1], '127.0.0.1')
      assert.equal(String(typeof first === 'object' ? first.port : first), origin.port)
    }
    return Reflect.apply(connect, this, raw)
  } as typeof connect
  return () => { globalThis.fetch = fetch; Socket.prototype.connect = connect }
}
export async function localModel(systems: Record<typeof ARMS[number], string>, user: string) {
  const requests: { arm: typeof ARMS[number]; userSha256: string }[] = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer local-test-only')
      let raw = ''
      for await (const chunk of req) { raw += chunk; assert.ok(raw.length < 100000) }
      const body = JSON.parse(raw)
      if (body.messages?.[0]?.content === 'Offline interrupted-stream fixture') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"unfinished fixture"}}]}\n\n')
        setTimeout(() => res.destroy(), 75)
        return
      }
      const arm = ARMS.find(a => systems[a] === body.messages[0]?.content)
      assert.ok(arm)
      assert.equal(body.messages[1]?.content, user)
      assert.equal(body.messages.length, 2)
      assert.equal(body.model, POLICY.model)
      assert.equal(body.stream, true); assert.equal(body.temperature, POLICY.temperature); assert.equal(body.seed, POLICY.modelSeed)
      assert.equal(body.enable_thinking, POLICY.thinking); assert.equal(body.reasoning_effort, POLICY.reasoningEffort); assert.equal(body.max_tokens, POLICY.maxOutputTokens)
      assert.deepEqual(body.messages.map((m: {role: string}) => m.role), ['system','user'])
      requests.push({ arm, userSha256: sha(user) })
      const reroll = { op: 'revise_opening', layer: 'general', section: 'reroll', reason: 'test alternative dice allocation', entries: arm === 'v3-patch'
        ? [{ keepElements: ['electro', 'omni', 'cryo'], minKeep: 3, reason: 'fixture-legacy-reroll' }]
        : [{ intentIds: ['raiden_default_axis'], buckets: [{ kind: 'element', element: 'electro', count: 3 }], reason: 'fixture-raiden-intent' }, { buckets: [{ kind: 'element', element: 'electro', count: 3 }, { kind: 'element', element: 'cryo', count: 2 }], when: [{ field: 'self.active.canAct', op: '==', value: true }], reason: 'fixture-two-colour-buckets' }] }
      const ops = arm === 'v3-patch' ? [reroll] : [reroll, { op: 'revise_on_defeat_choose_active', layer: 'general', reason: 'test replacement priority', entries: [{ targetDefId: 1107, reason: 'prefer surviving Shenhe' }, { targetDefId: 1407, reason: 'second replacement' }] },
        { op: 'revise_hand_policy', layer: 'general', reason: 'release the slow engine after early setup', handPolicy: { protect: [{ cardDefId: 323004, lastRound: 2 }], latePlayMaxRound: [{ cardDefId: 323004, round: 3 }] } }]
      const content = JSON.stringify({ action: 'patch', ops })
      const packet = { model: POLICY.model, choices: [{ delta: { content, reasoning_content: 'local-mock-reasoning' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 60, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 } }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`)
    } catch { res.writeHead(400); res.end('mock protocol mismatch') }
  })
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { baseUrl, apiKey: 'local-test-only', requests, async close() {
    server.closeAllConnections()
    await new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok()))
  } }
}
