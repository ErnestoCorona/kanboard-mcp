/**
 * Tests for the graceful shutdown of the HTTP transport: `trackConnections`,
 * `closeGracefully` and `serveUntilSignal`.
 *
 * A request in flight must be answered completely; a connection that owes no
 * response is closed at once; a connection that never gets its response must
 * not keep the server open past the grace period.
 */

import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import {
  closeGracefully,
  serveUntilSignal,
  trackConnections,
} from "../../../src/transports/http.js";
import type { Logger } from "../../../src/shared/logger.js";

/** A tracked server; `handle` is called with a function that sends the answer. */
function makeServer(handle: (answer: (body: string | Buffer) => void) => void): Server {
  const server = createServer((req, res) => {
    req.resume();
    handle((body) => res.end(body));
  });
  trackConnections(server);
  return server;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function open(port: number): Promise<{ socket: Socket; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => {
      const closed = new Promise<void>((done) => {
        socket.on("close", () => {
          done();
        });
      });
      socket.resume();
      resolve({ socket, closed });
    });
    socket.on("error", reject);
  });
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("closeGracefully", () => {
  it("lets a request in flight finish and then resolves, well before the grace period ends", async () => {
    let answer: (body: string) => void = () => undefined;
    let arrived: () => void = () => undefined;
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const server = makeServer((send) => {
      answer = send;
      arrived();
    });
    const port = await listen(server);
    const response = fetch(`http://127.0.0.1:${String(port)}/`).then((res) => res.text());
    await requestArrived;

    const begun = performance.now();
    const closed = closeGracefully(server, 5_000);
    setTimeout(() => {
      answer("done");
    }, 100);

    expect(await response).toBe("done");
    await closed;
    expect(performance.now() - begun).toBeLessThan(2_000);
    expect(server.listening).toBe(false);
  });

  it("delivers a large response to a slow reader completely before it closes the connection", async () => {
    const body = Buffer.alloc(8 * 1024 * 1024, "y");
    let answer: (body: Buffer) => void = () => undefined;
    let arrived: () => void = () => undefined;
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const server = makeServer((send) => {
      answer = send;
      arrived();
    });
    const port = await listen(server);

    const received = new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/" }, (res) => {
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          // A slow reader: the response stays buffered on the server for a while.
          res.pause();
          setTimeout(() => res.resume(), 5);
        });
        res.on("end", () => {
          resolve(bytes);
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
    await requestArrived;

    const closed = closeGracefully(server, 10_000);
    answer(body);

    expect(await received).toBe(body.length);
    await closed;
  }, 20_000);

  it("does not cut a response that had ended, but was still being sent, when shutdown began", async () => {
    const body = Buffer.alloc(8 * 1024 * 1024, "z");
    const server = makeServer((send) => {
      send(body);
    });
    const port = await listen(server);

    let firstChunk: () => void = () => undefined;
    const receiving = new Promise<void>((resolve) => {
      firstChunk = resolve;
    });
    const received = new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/" }, (res) => {
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          firstChunk();
          res.pause();
          setTimeout(() => res.resume(), 5);
        });
        res.on("end", () => {
          resolve(bytes);
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
    // The handler has called end(); most of the body is still buffered in the server.
    await receiving;

    const closed = closeGracefully(server, 10_000);

    expect(await received).toBe(body.length);
    await closed;
  }, 20_000);

  it("does not hand a request to the handler that arrives on a connection after its last response", async () => {
    let handled = 0;
    let answer: (body: string) => void = () => undefined;
    let arrived: () => void = () => undefined;
    const requestArrived = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const server = makeServer((send) => {
      handled++;
      answer = send;
      arrived();
    });
    const port = await listen(server);
    const { socket, closed } = await open(port);
    let received = "";
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1");
      // A keep-alive client that reuses the connection the moment it has its answer.
      if (received.includes("first")) socket.write("GET /second HTTP/1.1\r\nHost: x\r\n\r\n");
    });
    socket.write("GET /first HTTP/1.1\r\nHost: x\r\n\r\n");
    await requestArrived;

    const stopped = closeGracefully(server, 2_000);
    answer("first");
    await stopped;
    await closed;

    expect(handled).toBe(1);
    expect(received.toLowerCase()).toContain("connection: close");
  });

  it("refuses new connections once shutdown has started", async () => {
    const server = makeServer((send) => {
      send("ok");
    });
    const port = await listen(server);

    await closeGracefully(server, 1_000);

    await expect(fetch(`http://127.0.0.1:${String(port)}/`)).rejects.toThrow();
  });

  it.each([
    ["never sent a request", ""],
    ["is in the middle of a request head", "POST /mcp HTTP/1.1\r\nHost: x\r\n"],
  ])("closes a connection that %s at once", async (_name, bytes) => {
    const server = makeServer(() => undefined);
    const port = await listen(server);
    const { socket, closed } = await open(port);
    if (bytes !== "") socket.write(bytes);
    await pause(50);

    const begun = performance.now();
    await closeGracefully(server, 5_000);
    await closed;

    expect(performance.now() - begun).toBeLessThan(1_000);
  });

  it("closes an idle keep-alive connection at once", async () => {
    const server = makeServer((send) => {
      send("ok");
    });
    const port = await listen(server);
    const { socket, closed } = await open(port);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await pause(100);

    const begun = performance.now();
    await closeGracefully(server, 5_000);
    await closed;

    expect(performance.now() - begun).toBeLessThan(1_000);
  });

  it.each([
    ["is never answered", "GET / HTTP/1.1\r\nHost: x\r\n\r\n"],
    ["never finishes its upload", "POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{"],
  ])("cuts a request that %s when the grace period ends", async (_name, bytes) => {
    const server = makeServer(() => undefined);
    const port = await listen(server);
    const { socket, closed } = await open(port);
    socket.write(bytes);
    await pause(50);

    const begun = performance.now();
    await closeGracefully(server, 300);
    const elapsed = performance.now() - begun;
    await closed;

    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("stops the timer with which Node checks the request timeouts", async () => {
    const server = makeServer((send) => {
      send("ok");
    });
    await listen(server);
    // Node keeps this interval under a symbol; a closed server must not leave it running.
    const key = Object.getOwnPropertySymbols(server).find((symbol) =>
      String(symbol.description).includes("connectionsCheckingInterval"),
    );
    if (key === undefined) throw new Error("Node no longer names the interval like this");
    const interval = (server as unknown as Record<symbol, { _destroyed: boolean } | undefined>)[
      key
    ];
    expect(interval?._destroyed).toBe(false);

    await closeGracefully(server, 1_000);

    expect(interval?._destroyed).toBe(true);
  });

  it("leaves closeIdleConnections of the server as it was", async () => {
    const server = makeServer((send) => {
      send("ok");
    });
    await listen(server);

    await closeGracefully(server, 1_000);

    expect(Object.hasOwn(server, "closeIdleConnections")).toBe(false);
  });

  it("puts back a closeIdleConnections the server had of its own, and does not call it", async () => {
    const server = makeServer((send) => {
      send("ok");
    });
    await listen(server);
    const own = vi.fn();
    server.closeIdleConnections = own;

    await closeGracefully(server, 1_000);

    expect(Object.getOwnPropertyDescriptor(server, "closeIdleConnections")?.value).toBe(own);
    expect(own).not.toHaveBeenCalled();
  });

  it("resolves for a server that is not listening", async () => {
    await expect(closeGracefully(createServer(), 100)).resolves.toBeUndefined();
  });
});

describe("serveUntilSignal", () => {
  const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;

  async function start(): Promise<{
    server: Server;
    signals: EventEmitter;
    stopped: Promise<void>;
  }> {
    const server = makeServer((send) => {
      send("ok");
    });
    await listen(server);
    const signals = new EventEmitter();
    return { server, signals, stopped: serveUntilSignal(server, logger, 1_000, signals) };
  }

  it.each(["SIGINT", "SIGTERM"])(
    "closes the server on %s and removes its listeners",
    async (signal) => {
      const { server, signals, stopped } = await start();
      expect(server.listening).toBe(true);

      signals.emit(signal);
      await stopped;

      expect(server.listening).toBe(false);
      expect(signals.listenerCount("SIGINT")).toBe(0);
      expect(signals.listenerCount("SIGTERM")).toBe(0);
    },
  );

  it.each([
    ["the same signal", "SIGTERM"],
    ["the other signal", "SIGINT"],
  ])("cuts every connection at once when %s follows", async (_name, second) => {
    // A request that is never answered: only the grace period (10 s) or a second signal ends it.
    const server = makeServer(() => undefined);
    const port = await listen(server);
    const signals = new EventEmitter();
    const stopped = serveUntilSignal(server, logger, 10_000, signals);
    const { socket, closed } = await open(port);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await pause(50);

    const begun = performance.now();
    signals.emit("SIGTERM");
    await pause(50);
    expect(server.listening).toBe(false);
    signals.emit(second);
    await stopped;
    await closed;

    expect(performance.now() - begun).toBeLessThan(2_000);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("keeps listening for signals while it shuts down, as a process with PID 1 must", async () => {
    const server = makeServer(() => undefined);
    const port = await listen(server);
    const signals = new EventEmitter();
    const stopped = serveUntilSignal(server, logger, 300, signals);
    const { socket } = await open(port);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await pause(50);

    signals.emit("SIGTERM");

    expect(signals.listenerCount("SIGTERM")).toBe(1);
    expect(signals.listenerCount("SIGINT")).toBe(1);
    await stopped;
  });

  it("does not resolve before a signal arrives", async () => {
    const { server, signals, stopped } = await start();
    let resolved = false;
    void stopped.then(() => {
      resolved = true;
    });

    await pause(100);
    expect(resolved).toBe(false);
    expect(server.listening).toBe(true);

    signals.emit("SIGINT");
    await stopped;
  });
});
