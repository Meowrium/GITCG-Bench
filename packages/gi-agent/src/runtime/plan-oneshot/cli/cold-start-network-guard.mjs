// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test-only preload: block **all non-loopback network** in cold-process regression.
// Any fetch whose URL host is not loopback exits 97 — so a test that expects a
// usage/preflight branch cannot pass by silently contacting a remote endpoint.
// Loopback fetches are still delegated (they fail fast if nothing listens).
/* global URL, process */

const real = globalThis.fetch
globalThis.fetch = (input, init) => {
  const raw = typeof input === "string"
    ? input
    : input && typeof input === "object" && "url" in input
      ? String(input.url)
      : String(input)
  let host = ""
  try {
    host = new URL(raw).hostname
  } catch {
    process.exit(97)
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) process.exit(97)
  return real(input, init)
}
