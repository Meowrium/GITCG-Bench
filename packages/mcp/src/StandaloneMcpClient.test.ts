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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import { afterEach, describe, expect, it } from "vitest";
import { StandaloneMcpClient } from "./StandaloneMcpClient";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("StandaloneMcpClient.chooseAction fast-opponent handling", () => {
  it("resolves immediately when lastCommandResult confirms commandId even if status fields match before", async () => {
    let statusCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return jsonResponse({
            hasPendingRpc: true,
            pendingMethod: "action",
            gamePhase: "action",
            currentPlayer: 0,
            lastCommandResult: null,
          });
        }
        return jsonResponse({
          hasPendingRpc: true,
          pendingMethod: "action",
          gamePhase: "action",
          currentPlayer: 0,
          lastCommandResult: {
            id: "cmd_fast_1",
            success: true,
            message: "Command applied",
          },
        });
      }
      if (url.endsWith("/action")) {
        return jsonResponse({
          success: true,
          commandId: "cmd_fast_1",
          message: "Command applied",
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new StandaloneMcpClient("http://127.0.0.1:3901", 0);
    const res = await client.chooseAction(1, []);
    expect(res.success).toBe(true);
    expect(res.commandId).toBe("cmd_fast_1");
    expect(statusCalls).toBe(2);
  });

  it("returns failure immediately when lastCommandResult reports rejection for commandId", async () => {
    let statusCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return jsonResponse({
            hasPendingRpc: true,
            pendingMethod: "action",
            gamePhase: "action",
            currentPlayer: 0,
            lastCommandResult: null,
          });
        }
        return jsonResponse({
          hasPendingRpc: true,
          pendingMethod: "action",
          gamePhase: "action",
          currentPlayer: 0,
          lastCommandResult: {
            id: "cmd_rej_1",
            success: false,
            message: "bad dice",
          },
        });
      }
      if (url.endsWith("/action")) {
        return jsonResponse({
          success: true,
          commandId: "cmd_rej_1",
          message: "Queued",
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new StandaloneMcpClient("http://127.0.0.1:3901", 0);
    const res = await client.chooseAction(1, []);
    expect(res.success).toBe(false);
    expect(res.error).toBe("bad dice");
    expect(statusCalls).toBe(2);
  });

  it("resolves immediately when after.gameOver is true even if before had same pendingMethod", async () => {
    let statusCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        statusCalls += 1;
        if (statusCalls === 1) {
          return jsonResponse({
            hasPendingRpc: true,
            pendingMethod: "action",
            gamePhase: "action",
            currentPlayer: 0,
            gameOver: false,
          });
        }
        return jsonResponse({
          hasPendingRpc: false,
          pendingMethod: "action",
          gamePhase: "action",
          currentPlayer: 0,
          gameOver: true,
          winner: 0,
        });
      }
      if (url.endsWith("/action")) {
        return jsonResponse({
          success: true,
          commandId: "cmd_win_1",
          message: "Queued",
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as unknown as typeof fetch;

    const client = new StandaloneMcpClient("http://127.0.0.1:3901", 0);
    const res = await client.chooseAction(1, []);
    expect(res.success).toBe(true);
    expect(res.commandId).toBe("cmd_win_1");
    expect(statusCalls).toBe(2);
  });
});
