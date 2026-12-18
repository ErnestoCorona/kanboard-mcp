/**
 * The helper that starts the HTTP transport as a child process for other
 * tests: a child whose port was taken between choosing and binding it is
 * started again on another port, so those tests do not fail when test files
 * run in parallel.
 */

import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { freePort, startHttpChild } from "./http-child.js";

describe("startHttpChild", () => {
  it("starts the server again on another port when the first one was taken meanwhile", async () => {
    // Somebody else has the port that was chosen first.
    const other = createServer((_req, res) => {
      res.writeHead(418).end();
    });
    const taken = await new Promise<number>((resolve) => {
      other.listen(0, "127.0.0.1", () => {
        resolve((other.address() as AddressInfo).port);
      });
    });
    const chosen: number[] = [];
    const pickPort = async (): Promise<number> => {
      const port = chosen.length === 0 ? taken : await freePort();
      chosen.push(port);
      return port;
    };

    const started = await startHttpChild({ KANBOARD_URL: "http://127.0.0.1:9" }, [], pickPort);
    try {
      expect(chosen).toHaveLength(2);
      expect(started.port).toBe(chosen[1]);
      expect(started.port).not.toBe(taken);
      expect(started.exited()).toBe(false);
      expect(started.stderr()).toContain("listening (http transport)");
      // The port is the child's own: it is the kanboard-mcp server that answers there.
      const health = await fetch(`http://127.0.0.1:${String(started.port)}/healthz`);
      expect(await health.json()).toMatchObject({ status: "ok", name: "kanboard-mcp" });
    } finally {
      started.child.kill("SIGKILL");
      other.closeAllConnections();
      other.close();
    }
  }, 60_000);

  it("fails with the log of the child when the server cannot start for another reason", async () => {
    await expect(startHttpChild({ KANBOARD_URL: "not a url" })).rejects.toThrow(/did not start on port \d+:[\s\S]*KANBOARD_URL/);
  }, 60_000);
});
