/**
 * Tests for what `createHttpServer` settles before the first request: the tools
 * are registered once at startup with the HTTP options (no local files, no
 * local config, read-only when asked), a broken registration fails startup
 * instead of every later request, and the server does not wait for a slow or
 * silent client without limit.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { PassThrough } from "node:stream";
import pino from "pino";

const registerTools = vi.hoisted(() =>
  vi.fn<(server: unknown, deps: Record<string, unknown>, opts?: Record<string, unknown>) => void>(),
);

vi.mock("../../../src/tools/index.js", () => ({ registerTools }));

import { createHttpServer, DEFAULT_HTTP_LIMITS } from "../../../src/transports/http.js";
import { ApiClient } from "../../../src/handler/api-client.js";

const OPTIONS = {
  version: "0.0.0-test",
  kanboardUrl: "http://kanboard.http-startup.invalid",
  timeoutMs: 1_000,
  logger: pino({ level: "silent" }, new PassThrough()),
};

beforeEach(() => {
  registerTools.mockReset();
});

describe("createHttpServer", () => {
  it("registers the tools once, without local files and without local config, before it serves anything", () => {
    createHttpServer(OPTIONS);

    expect(registerTools).toHaveBeenCalledOnce();
    const [, deps, opts] = registerTools.mock.calls[0] ?? [];
    expect(opts).toEqual({ localFiles: false, readOnly: false });
    expect(deps).toMatchObject({ localConfig: false });
  });

  it("registers only the read tools when read-only", () => {
    createHttpServer({ ...OPTIONS, readOnly: true });

    expect(registerTools.mock.calls[0]?.[2]).toEqual({ localFiles: false, readOnly: true });
  });

  it("makes no call to Kanboard at startup", () => {
    const callSpy = vi.spyOn(ApiClient.prototype, "call");
    try {
      createHttpServer(OPTIONS);

      expect(callSpy).not.toHaveBeenCalled();
    } finally {
      callSpy.mockRestore();
    }
  });

  it("throws when the tools cannot be registered, so the server never starts", () => {
    registerTools.mockImplementation(() => {
      throw new Error('Tool "new_tool" has no entry in TOOL_ANNOTATIONS');
    });

    expect(() => createHttpServer(OPTIONS)).toThrow('Tool "new_tool" has no entry');
  });

  it("limits body size, how long a request may take to arrive and how many connections are open", () => {
    const server = createHttpServer(OPTIONS);

    expect(DEFAULT_HTTP_LIMITS).toMatchObject({
      maxBodyBytes: 1024 * 1024,
      headersTimeoutMs: 10_000,
      requestTimeoutMs: 30_000,
      timeoutCheckIntervalMs: 1_000,
      maxConnections: 256,
    });
    expect(server.headersTimeout).toBe(10_000);
    expect(server.maxConnections).toBe(256);
    // Node's own limit is only the backstop behind the per-request limit.
    expect(server.requestTimeout).toBe(35_000);
  });

  it("applies the limits it is given", () => {
    const server = createHttpServer({
      ...OPTIONS,
      limits: { headersTimeoutMs: 1_000, requestTimeoutMs: 2_000, maxConnections: 8 },
    });

    expect(server.headersTimeout).toBe(1_000);
    expect(server.requestTimeout).toBe(7_000);
    expect(server.maxConnections).toBe(8);
  });
});
