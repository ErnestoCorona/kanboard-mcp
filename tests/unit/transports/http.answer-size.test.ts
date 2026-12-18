/**
 * Probe of the independent check of 614e0c0 (T15, finding F1), kept as a test:
 * what Kanboard ANSWERS is part of what a request in flight holds. A caller
 * Kanboard accepts asks for the comments of a task that has 100 of them, each
 * 65,000 characters long, on 32 connections, and takes none of the answers.
 * Before T16 that ended a server with a 512 MB heap within two seconds.
 *
 * The probe as it was written, except for how the server is started: its port
 * was chosen with a server that was closed again before the child bound it,
 * which fails when another test file takes the port in between. The child is
 * now started with `startHttpChild`, which starts it again on another port in
 * that case and returns once it listens.
 */

import { describe, it, expect } from "vitest";
import { createServer, get as httpGet, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { startHttpChild } from "./http-child.js";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server: Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });

describe("what Kanboard answers is part of what a request in flight holds (verifier, T15)", () => {
  it("32 unread list_comments answers over 100 comments of 65,000 characters do not end a 512 MB server", async () => {
    // One task, 100 comments, each 65,000 characters with one outside Latin-1 (two bytes per character).
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: String(i + 1), task_id: "101", user_id: "7", date_creation: "1700000000", date_modification: "1700000000",
      comment: `Ā${"x".repeat(64_999)}`, reference: "", visibility: "app-user", username: "alice", name: "Alice",
      email: null, avatar_path: null,
    }));
    const kanboard = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      req.on("end", () => {
        const call = JSON.parse(text) as { id: unknown; method: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: call.method === "getAllComments" ? rows : null }));
      });
    });
    const kanboardPort = await listen(kanboard);
    const { port, child, stderr, exited } = await startHttpChild(
      { KANBOARD_URL: `http://127.0.0.1:${String(kanboardPort)}` },
      ["--max-old-space-size=512"],
    );
    const sockets: Socket[] = [];
    try {
      const body = JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "list_comments", arguments: { task_id: 101, limit: 100 } },
      });
      const request =
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n" +
        "Accept: application/json, text/event-stream\r\n" +
        `Authorization: Basic ${Buffer.from("alice:alice-answer-size-token-01").toString("base64")}\r\n` +
        `Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`;
      // 32 callers Kanboard accepts, none of them takes its answer.
      for (let i = 0; i < 32; i++) {
        const socket = connect(port, "127.0.0.1", () => {
          socket.write(request);
        });
        socket.pause();
        socket.on("error", () => undefined);
        sockets.push(socket);
      }
      await pause(5_000);
      const health = await new Promise<number>((resolve) => {
        const req = httpGet({ host: "127.0.0.1", port, path: "/healthz", agent: false, timeout: 3_000 }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("timeout", () => req.destroy());
        req.on("error", () => {
          resolve(0);
        });
      });
      // Observed at 614e0c0 (and at 281a81e): the server ends with SIGABRT, heap out of memory, within 2 s.
      expect(stderr()).not.toContain("heap out of memory");
      expect(exited()).toBe(false);
      expect(health).toBe(200);
    } finally {
      for (const socket of sockets) socket.destroy();
      child.kill("SIGKILL");
      kanboard.closeAllConnections();
      kanboard.close();
    }
  }, 60_000);
});
