/**
 * Hardening probes of the HTTP transport (T7 security verification): what a
 * client without valid credentials can make the server do, sent as raw bytes.
 * Specs S4, S5, S6, S8, S10, S14.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createPlainServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import pino from "pino";
import { createHttpServer, isLoopback, type HttpServerOptions } from "../../../src/transports/http.js";
import { startFakeKanboard, startTrap, type FakeKanboard, type FakeUser } from "./fake-kanboard.js";

const ALICE: FakeUser = { id: 11, username: "alice", token: "alice-token-0123456789", name: "Alice", projectIds: [7] };
const APP: FakeUser = { id: 1, username: "jsonrpc", token: "app-token-5555555555", name: "", projectIds: [7] };
const OK_ORIGIN = "https://ok.http-hardening.example";

const basic = (username: string, token: string): string =>
  `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
const AS_ALICE = `Authorization: ${basic(ALICE.username, ALICE.token)}`;
const call = (name: string, args: Record<string, unknown> = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

let kanboard: FakeKanboard;
const servers: Server[] = [];

async function serve(extra: Partial<HttpServerOptions> = {}, kanboardUrl = kanboard.url): Promise<number> {
  const server = createHttpServer({
    version: "9.9.9-test",
    kanboardUrl,
    timeoutMs: 5_000,
    logger: pino({ level: "silent" }, new PassThrough()),
    ...extra,
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/** Send raw bytes; resolve with everything answered until the server closes or `waitMs` pass. */
function raw(port: number, data: string, waitMs = 2_000): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(data);
    });
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(text);
    };
    const timer = setTimeout(done, waitMs);
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
    });
    socket.on("close", done);
    socket.on("error", () => undefined);
  });
}

function request(target: string, headers: string[], body = "", method = "POST", close = true): string {
  return [
    `${method} ${target} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    ...headers,
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    ...(close ? ["Connection: close"] : []),
    "",
    body,
  ].join("\r\n");
}

const statuses = (text: string): string[] => [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((m) => m[1] ?? "");
const usernamesSince = (index: number): (string | null)[] => kanboard.calls.slice(index).map((c) => c.username);

beforeAll(async () => {
  kanboard = await startFakeKanboard([ALICE, APP], [{ id: 7, name: "Alpha", identifier: "ALPHA", tasks: ["one"] }]);
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  await kanboard.close();
});

describe("Authorization header (S5)", () => {
  it("decides on the first of two Authorization headers and ignores Proxy-Authorization", async () => {
    const port = await serve();
    const before = kanboard.calls.length;
    const two = await raw(port, request("/mcp", ["Authorization: Bearer x", AS_ALICE], call("list_projects")));
    const proxy = await raw(port, request("/mcp", [`Proxy-${AS_ALICE}`], call("list_projects")));
    expect(statuses(two)).toEqual(["401"]);
    expect(statuses(proxy)).toEqual(["401"]);
    expect(kanboard.calls.length).toBe(before);
  });
});

describe("app mode look-alikes (S6)", () => {
  it.each([["JSONRPC"], ["jsonrpc "], [" jsonrpc"], ["jsonrpc\u200b"], ["%6asonrpc"]])(
    "sends %j to Kanboard as exactly that user, never as jsonrpc",
    async (username) => {
      const port = await serve();
      const before = kanboard.calls.length;
      const answer = await raw(port, request("/mcp", [`Authorization: ${basic(username, APP.token)}`], call("list_projects")));
      expect(statuses(answer)).toEqual(["200"]);
      expect(answer).toContain("AUTH_FAILED");
      expect(usernamesSince(before)).toEqual([username]);
    },
  );

  // Changed from the verifier's version (403 for a leading mark, AUTH_FAILED for a trailing
  // one): a byte order mark is no longer stripped or passed on. Credentials that contain
  // U+FEFF anywhere are malformed (401), so no name with an invisible mark reaches Kanboard.
  it.each([
    ["before jsonrpc", "\ufeffjsonrpc", APP.token],
    ["after jsonrpc", "jsonrpc\ufeff", APP.token],
    ["inside a username", "ali\ufeffce", ALICE.token],
    ["in the token", ALICE.username, `${ALICE.token}\ufeff`],
  ])("refuses credentials with a byte order mark %s as malformed", async (_where, username, token) => {
    const port = await serve();
    const before = kanboard.calls.length;
    const answer = await raw(port, request("/mcp", [`Authorization: ${basic(username, token)}`], call("list_projects")));
    expect(statuses(answer)).toEqual(["401"]);
    expect(kanboard.calls.length).toBe(before);
  });
});

describe("Origin header shapes (S8)", () => {
  it.each([
    ["null", ["Origin: null"]],
    ["an empty value", ["Origin:"]],
    ["two headers, the allowed one first", [`Origin: ${OK_ORIGIN}`, "Origin: https://evil.example"]],
    ["the allowed origin twice", [`Origin: ${OK_ORIGIN}`, `Origin: ${OK_ORIGIN}`]],
  ])("refuses %s with 403, also with valid credentials", async (_name, lines) => {
    const port = await serve({ allowedOrigins: [OK_ORIGIN] });
    const before = kanboard.calls.length;
    const answer = await raw(port, request("/mcp", [AS_ALICE, ...lines], call("list_projects")));
    expect(statuses(answer)).toEqual(["403"]);
    expect(kanboard.calls.length).toBe(before);
  });
});

describe("request framing (S10)", () => {
  it("refuses Content-Length together with Transfer-Encoding and executes nothing behind it", async () => {
    const port = await serve();
    const answer = await raw(
      port,
      `POST /mcp HTTP/1.1\r\nHost: x\r\n${AS_ALICE}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n` +
        "0\r\n\r\nGET /healthz HTTP/1.1\r\nHost: x\r\n\r\n",
    );
    expect(statuses(answer)).toEqual(["400"]);
  });

  it("does not execute the unread body of a refused request", async () => {
    const port = await serve();
    const hidden = "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n";
    const answer = await raw(port, request("/mcp", [], hidden, "POST", false) + request("/healthz", [], "", "GET"));
    expect(statuses(answer)).toEqual(["401", "200"]);
  });

  it("does not execute the unread body of a refused request when the next request comes after the answer", async () => {
    const port = await serve();
    const hidden = "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n";
    const answer = await new Promise<string>((resolve) => {
      let text = "";
      let asked = false;
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(request("/mcp", [], hidden, "POST", false));
      });
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("latin1");
        // A keep-alive client: the second request follows the complete first answer
        // (chunked: it ends with the empty chunk).
        if (!asked && text.endsWith("\r\n0\r\n\r\n")) {
          asked = true;
          socket.write(request("/healthz", [], "", "GET"));
        }
      });
      socket.on("close", () => {
        resolve(text);
      });
      socket.on("error", () => undefined);
    });
    expect(statuses(answer)).toEqual(["401", "200"]);
  });

  it("serves the requests of one connection one at a time: pipelining never multiplies the calls to Kanboard", async () => {
    const port = await serve();
    const hold = kanboard.hold((c) => c.method === "getMyProjects");
    const before = kanboard.calls.length;
    const one = request("/mcp", [AS_ALICE], call("list_projects"), "POST", false);
    const answered = raw(port, one.repeat(5), 2_500);
    await hold.arrived;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const reachedKanboard = kanboard.calls.length - before;
    hold.release();
    await answered;
    expect(reachedKanboard).toBe(1);
  });
});

describe("routing of unusual request targets", () => {
  it.each(["/healthz/../mcp", "/./mcp", "/x/%2e%2e/mcp", "/healthz/..\\mcp", "//evil.example/mcp"])(
    "does not route %s to /mcp",
    async (target) => {
      const port = await serve();
      expect(statuses(await raw(port, request(target, [], call("list_projects"))))).toEqual(["404"]);
    },
  );

  it.each([
    "http://127.0.0.1/mcp",
    "http://evil.example/mcp",
    "/mcp/",
    "/mcp/.",
    "/MCP",
    "/%6dcp",
    "/mcp%2f",
    "/mcp;v=1",
    "/mcp#fragment",
    "/mcp/../mcp",
  ])("answers 404 to the request target %s, also with valid credentials", async (target) => {
    const port = await serve();
    const before = kanboard.calls.length;
    const answer = await raw(port, request(target, [AS_ALICE], call("list_projects")));
    expect(statuses(answer)).toEqual(["404"]);
    expect(kanboard.calls.length).toBe(before);
  });

  it.each([
    "/mcp/../healthz",
    "/./healthz",
    "/healthz/",
    "/HEALTHZ",
    "/%68ealthz",
    "//127.0.0.1/healthz",
    "http://127.0.0.1/healthz",
  ])("does not route %s to /healthz", async (target) => {
    const port = await serve();
    expect(statuses(await raw(port, request(target, [], "", "GET")))).toEqual(["404"]);
  });

  it("routes the exact paths, with or without a query string", async () => {
    const port = await serve();
    const before = kanboard.calls.length;
    const plain = await raw(port, request("/mcp", [AS_ALICE], call("list_projects")));
    const withQuery = await raw(port, request("/mcp?a=/../x&b=?", [AS_ALICE], call("list_projects")));
    const emptyQuery = await raw(port, request("/mcp?", [], call("list_projects")));
    const health = await raw(port, request("/healthz", [], "", "GET"));
    const healthWithQuery = await raw(port, request("/healthz?probe=1", [], "", "GET"));
    expect(statuses(plain)).toEqual(["200"]);
    expect(statuses(withQuery)).toEqual(["200"]);
    expect(statuses(emptyQuery)).toEqual(["401"]);
    expect(statuses(health)).toEqual(["200"]);
    expect(statuses(healthWithQuery)).toEqual(["200"]);
    expect(usernamesSince(before)).toEqual(["alice", "alice"]);
  });

  it("logs the path of an unusual target as before: normalised, without host and without query string", async () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
    const port = await serve({ logger: pino({ level: "info" }, stream) });
    await raw(port, request("/healthz/../mcp?token=never-log-this-query", [], call("list_projects")));
    await raw(port, request("//never-log-this-host.example/mcp", [], call("list_projects")));
    await raw(port, request("http://never-log-this-host.example/x/../mcp", [], call("list_projects")));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const lines = chunks
      .join("")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => [line["path"], line["status"]])).toEqual([
      ["/mcp", 404],
      ["/mcp", 404],
      ["/mcp", 404],
    ]);
    expect(chunks.join("")).not.toContain("never-log-this");
  });
});

describe("isLoopback", () => {
  it.each(["localhost", "::1", "127.0.0.1", "127.0.0.53", "127.255.255.254"])(
    "takes %s for an address of this machine only",
    (host) => {
      expect(isLoopback(host)).toBe(true);
    },
  );

  it.each([
    "127.evil.example",
    "127.0.0.1.evil.example",
    "127.0.0.1.nip.io",
    "127.1",
    "127.0.0.256",
    "0127.0.0.1",
    "0.0.0.0",
    "::",
    "192.168.1.10",
    "localhost.evil.example",
    "LOCALHOST.",
    "",
  ])("does not take %j for one", (host) => {
    expect(isLoopback(host)).toBe(false);
  });
});

describe("Kanboard URL (S4)", () => {
  it("does not follow a redirect of the Kanboard endpoint to another host", async () => {
    const trap = await startTrap();
    const redirector = createPlainServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(307, { Location: `${trap.url}/jsonrpc.php` });
        res.end();
      });
    });
    const url = await new Promise<string>((resolve) => {
      redirector.listen(0, "127.0.0.1", () => {
        resolve(`http://127.0.0.1:${String((redirector.address() as AddressInfo).port)}`);
      });
    });
    try {
      const port = await serve({}, url);
      const answer = await raw(port, request("/mcp", [AS_ALICE], call("list_projects")), 5_000);
      expect(trap.hits()).toBe(0);
      expect(answer).toContain("UPSTREAM_ERROR");
    } finally {
      redirector.closeAllConnections();
      redirector.close();
      await trap.close();
    }
  });
});

describe("read-only mode, tools/call (S14)", () => {
  it.each(["create_task", "delete_task", "update_task", "create_comment", "attach_file_to_task", "CREATE_TASK", "create_task "])(
    "refuses %j as an unknown tool without calling Kanboard",
    async (name) => {
      const port = await serve({ readOnly: true });
      const before = kanboard.calls.length;
      const answer = await raw(port, request("/mcp", [AS_ALICE], call(name, { project_id: 7, task_id: 701, title: "x", content: "x" })));
      expect(statuses(answer)).toEqual(["200"]);
      expect(answer).toMatch(/Tool .* not found/);
      expect(kanboard.calls.length).toBe(before);
    },
  );
});
