// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Preloaded into the production CLI and inherited by its author/reflect subprocesses.
// Leave OS pipes alone (gnx/esbuild IPC); never resolve a hostname for an outbound TCP socket.
const { Socket } = require("node:net")
const origin = new URL(process.env.OPENAI_BASE_URL)
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port || origin.href !== `${origin.origin}/`) throw new Error("smoke requires a literal IPv4 loopback endpoint")
const connect = Socket.prototype.connect
Socket.prototype.connect = function (...args) {
  const normalized = Array.isArray(args[0]) ? args[0] : args
  const opt = normalized[0]
  const ipc = typeof opt === "string" && !/^\d+$/.test(opt) || typeof opt === "object" && opt.path != null && opt.port == null
  if (!ipc) {
    const host = typeof opt === "object" ? opt.host ?? opt.hostname : normalized[1]
    const port = typeof opt === "object" ? opt.port : opt
    if (host !== "127.0.0.1" || String(port) !== origin.port) throw new Error("smoke blocked an outbound socket outside its mock endpoint")
  }
  return connect.apply(this, args)
}
const fetchImpl = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
  if (url.href !== `${origin.origin}/chat/completions`) throw new Error("smoke blocked fetch outside its mock route")
  return fetchImpl(input, { ...init, redirect: "error" })
}
