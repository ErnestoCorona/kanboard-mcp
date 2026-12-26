/**
 * The pace of the requests to Kanboard over stdio. On 2026-12-24 one session that sent many
 * calls at once, and went on through its failures, had its whole network locked out.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { ApiClient } from "../../../src/handler/api-client.js";
import { Pace } from "../../../src/handler/pace.js";
import { RateLimitedError } from "../../../src/shared/errors.js";

const warn = vi.fn();
let pace: Pace;
/** When each request was sent, in milliseconds since the beginning. */
let sent: number[];
let begun: number;

type Send = (answered: (res: Response) => void) => Promise<unknown>;

const note = (): void => {
  sent.push(Math.round(performance.now() - begun));
};
/** A request that is answered with `status` after `ms`; the client throws unless it is 200. */
const reply =
  (status = 200, headers: Record<string, string> = {}, ms = 0): Send =>
  async (answered) => {
    note();
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    answered(new Response(null, { status, headers }));
    if (status !== 200) throw new Error(`HTTP ${String(status)}`);
    return status;
  };
const fails: Send = () => {
  note();
  return Promise.reject(new TypeError("fetch failed"));
};
/** The result, or the error, of a request that is sent now. */
const ask = (send: Send = reply(), signal?: AbortSignal): Promise<unknown> =>
  pace.run("getTask", send, signal).catch((err: unknown) => err);
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const REASONS = {
  rate_limited: "Kanboard asked for fewer requests",
  failing: "Kanboard did not answer, or failed, several times in a row",
  refused: "Kanboard refused too many requests in a short time (HTTP 400, 401, 403 or 404)",
  too_many: "too many requests are waiting already",
};
const refusal = (reason: keyof typeof REASONS, seconds: number): unknown =>
  expect.objectContaining({
    name: "RateLimitedError",
    method: "getTask",
    message:
      `This request was not sent: ${REASONS[reason]}. Going on could get this whole network ` +
      `locked out of the server. Wait ${String(seconds)} seconds before the next call, then ` +
      "make fewer calls at the same time.",
  });

beforeEach(() => {
  vi.useFakeTimers();
  warn.mockClear();
  sent = [];
  begun = performance.now();
  pace = new Pace({ warn });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the pace of requests", () => {
  it("20 go out at once, 4 at a time, and then one a second", async () => {
    const all = Array.from({ length: 24 }, () => ask(reply(200, {}, 10)));
    await pass(5_000);

    expect(await Promise.all(all)).toEqual(Array(24).fill(200));
    expect(sent.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => Math.floor(i / 4) * 10));
    expect(sent).toHaveLength(24);
    for (const [i, at] of sent.slice(20).entries()) {
      expect(Math.abs(at - (i + 1) * 1_000)).toBeLessThanOrEqual(10);
    }
  });

  it("refuses at once what would wait for 30 seconds; the others are sent once, in order", async () => {
    const order: number[] = [];
    const all = Array.from({ length: 60 }, (_, i) =>
      ask((answered) => {
        order.push(i);
        return reply()(answered);
      }),
    );
    expect(await all.at(-1)).toEqual(refusal("too_many", 30));
    await pass(31_000);

    const results = await Promise.all(all);
    expect(results.filter((r) => r === 200)).toHaveLength(49);
    expect(order).toEqual(Array.from({ length: 49 }, (_, i) => i));
    await pass(120_000);
    expect(sent).toHaveLength(49);
  });

  it("refuses after 30 seconds what waits for slow answers, and never sends it", async () => {
    const running = Array.from({ length: 4 }, () => ask(reply(200, {}, 55_000)));
    const send = vi.fn(reply());
    let result: unknown = "waits";
    void ask(send).then((r) => (result = r));

    await pass(29_999);
    expect(result).toBe("waits");
    await pass(1);
    expect(result).toEqual(refusal("too_many", 30));
    await pass(60_000);
    expect(await Promise.all(running)).toEqual(Array(4).fill(200));
    expect(send).not.toHaveBeenCalled();
    expect(await ask()).toBe(200);
  });

  it("a request whose caller leaves gives its turn to the next one", async () => {
    const controller = new AbortController();
    const running = Array.from({ length: 4 }, () => ask(reply(200, {}, 100)));
    const left = ask(reply(), controller.signal);
    const next = ask();
    controller.abort();

    expect(await left).toMatchObject({ name: "AbortError" });
    await pass(100);
    expect(await Promise.all([...running, next])).toEqual(Array(5).fill(200));
    expect(sent).toHaveLength(5);
  });

  it("once stopped, sends nothing that waits and nothing new, and leaves no timer", async () => {
    const running = Array.from({ length: 4 }, () => ask(reply(200, {}, 100)));
    const waiting = ask();
    pace.stop();

    expect(await waiting).toMatchObject({
      name: "RateLimitedError",
      message: "This request was not sent: the server is shutting down.",
    });
    expect(await ask()).toMatchObject({ name: "RateLimitedError" });
    await pass(100);
    expect(await Promise.all(running)).toEqual(Array(4).fill(200));
    expect(sent).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("when Kanboard does not answer", () => {
  const failFiveTimes = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) expect(await ask(fails)).toBeInstanceOf(TypeError);
  };

  it("sends nothing for a minute after 5 failures in a row, and logs it once", async () => {
    await failFiveTimes();

    expect(await ask()).toEqual(refusal("failing", 60));
    await pass(29_000);
    expect(await ask()).toEqual(refusal("failing", 31));

    expect(sent).toHaveLength(5);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { reason: "failing", pause_ms: 60_000 },
      "requests to Kanboard are paused",
    );
  });

  it("5xx counts as a failure, and an answer in between starts again", async () => {
    for (let i = 0; i < 4; i++) await ask(reply(503));
    expect(await ask()).toBe(200);
    for (let i = 0; i < 4; i++) await ask(reply(503));
    await ask(reply(403)); // It refuses, but it is there.
    for (let i = 0; i < 4; i++) await ask(reply(503));
    expect(warn).not.toHaveBeenCalled();
    await ask(reply(503));
    expect(await ask()).toEqual(refusal("failing", 60));
  });

  it("then tries one request, and waits twice as long when that fails too", async () => {
    await failFiveTimes();
    await pass(60_000);

    const [first, second] = [ask(fails), ask()];
    expect(await first).toBeInstanceOf(TypeError);
    expect(await second).toEqual(refusal("failing", 120));
    expect(sent).toHaveLength(6);

    await pass(120_000);
    expect(await ask()).toBe(200);
    expect(await Promise.all([ask(), ask(), ask()])).toEqual([200, 200, 200]);
    // The next pause is a first one again.
    await failFiveTimes();
    expect(await ask()).toEqual(refusal("failing", 60));
  });

  it("never pauses for longer than 10 minutes", async () => {
    await failFiveTimes();
    for (let i = 0; i < 6; i++) {
      await pass(600_000);
      await ask(fails);
    }
    expect(await ask()).toEqual(refusal("failing", 600));
  });

  it("those that were under way at that moment make the pause no longer", async () => {
    for (let i = 0; i < 4; i++) await ask(fails);
    const slow: Send = () => new Promise((_, reject) => setTimeout(reject, 10, new TypeError("x")));
    const all = Array.from({ length: 4 }, () => ask(slow));
    await pass(10);
    await Promise.all(all);
    expect(await ask()).toEqual(refusal("failing", 60));
  });

  it("a caller that leaves is no failure", async () => {
    for (let i = 0; i < 6; i++) {
      const controller = new AbortController();
      await ask(() => {
        controller.abort();
        return Promise.reject(new Error("aborted"));
      }, controller.signal);
    }
    expect(await ask()).toBe(200);
  });
});

describe("when Kanboard refuses", () => {
  it("429: waits as long as it says, if that is short", async () => {
    await ask(reply(429, { "Retry-After": "20" }));
    const next = ask();
    await pass(19_999);
    expect(sent).toHaveLength(1);
    await pass(1);
    expect(await next).toBe(200);
  });

  it.each([
    ["says 90 seconds", { "Retry-After": "90" }, 90],
    ["does not say how long", {}, 60],
    ["says something unusable", { "Retry-After": "soon" }, 60],
    ["says a day", { "Retry-After": "86400" }, 600],
  ])("429 that %s: refuses until then", async (_what, headers: Record<string, string>, seconds) => {
    await ask(reply(429, headers));
    expect(await ask()).toEqual(refusal("rate_limited", seconds));
  });

  it("429 with a date: refuses until that date", async () => {
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    await ask(reply(429, { "Retry-After": "Thu, 24 Dec 2026 10:02:00 GMT" }));
    expect(await ask()).toEqual(refusal("rate_limited", 120));
  });

  it("those that wait already are refused as well when a pause begins", async () => {
    const all = [
      ask(reply(429, {}, 10)),
      ...Array.from({ length: 6 }, () => ask(reply(200, {}, 50))),
    ];
    await pass(50);
    const results = await Promise.all(all);
    expect(results.slice(0, 4)).toEqual([new Error("HTTP 429"), 200, 200, 200]);
    expect(results.slice(4)).toEqual(Array(3).fill(refusal("rate_limited", 60)));
    expect(sent).toHaveLength(4);
  });

  it.each([400, 401, 403, 404])(
    "%i six times in a short time: a pause of a minute",
    async (status) => {
      for (let i = 0; i < 6; i++) {
        expect(await ask(reply(status))).toEqual(new Error(`HTTP ${String(status)}`));
      }
      expect(await ask()).toEqual(refusal("refused", 60));
      await pass(60_000);
      expect(await ask()).toBe(200);
    },
  );

  it("those that were under way when the pause for refusals began make it no longer", async () => {
    for (let i = 0; i < 5; i++) await ask(reply(403));
    const all = [10, 10_000, 20_000].map((ms) => ask(reply(403, {}, ms)));
    await pass(20_000);
    await Promise.all(all);

    // Begun by the sixth one, after 10 ms.
    expect(warn.mock.calls).toEqual([
      [{ reason: "refused", pause_ms: 60_000 }, "requests to Kanboard are paused"],
    ]);
    await pass(10);
    expect(await ask()).toEqual(refusal("refused", 40));
    await pass(20_000);
    const next = ask();
    await pass(19_999);
    expect(sent).toHaveLength(8);
    await pass(1);
    expect(await next).toBe(200);
  });

  it("refusals after the pause count again", async () => {
    for (let i = 0; i < 6; i++) await ask(reply(403));
    await pass(60_000);
    // Three of the six are forgotten by now.
    for (let i = 0; i < 2; i++) await ask(reply(403));
    expect(await ask()).toBe(200);
    await ask(reply(403));
    expect(await ask()).toEqual(refusal("refused", 60));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("the pause for refusals begins during a shorter one for a 429, and lasts its full minute", async () => {
    for (let i = 0; i < 5; i++) await ask(reply(403));
    const all = [ask(reply(429, { "Retry-After": "2" }, 10)), ask(reply(403, {}, 20))];
    await pass(20);
    await Promise.all(all);

    expect(warn.mock.calls.map(([about]) => about as unknown)).toEqual([
      { reason: "rate_limited", pause_ms: 2_000 },
      { reason: "refused", pause_ms: 60_000 },
    ]);
    expect(await ask()).toEqual(refusal("refused", 60));
    await pass(40_000);
    const next = ask();
    await pass(19_999);
    expect(sent).toHaveLength(7);
    await pass(1);
    expect(await next).toBe(200);
  });

  it("the same now and then, or with other statuses, is no reason", async () => {
    for (let i = 0; i < 20; i++) {
      await ask(reply(404));
      await ask(reply(413));
      await pass(20_000);
    }
    expect(sent).toHaveLength(40);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("a client with a pace", () => {
  const logger = pino({ level: "silent" });

  /** Run `work` against a server that answers with `listener`. */
  async function withServer(
    listener: RequestListener,
    work: (client: ApiClient, asked: () => number) => Promise<void>,
    opts: { paced?: boolean; timeoutMs?: number } = {},
  ): Promise<void> {
    vi.useRealTimers();
    let asked = 0;
    const server = createServer((req, res) => {
      asked++;
      req.resume().on("end", () => {
        listener(req, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const client = new ApiClient({
        config: {
          url: `http://127.0.0.1:${String(port)}`,
          apiToken: "t",
          mode: "app",
          timeoutMs: opts.timeoutMs ?? 5_000,
        },
        logger,
        ...(opts.paced === false ? {} : { pace }),
      });
      await work(client, () => asked);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("keeps the place of a request until the body of its answer has been read", async () => {
    let open = 0;
    let most = 0;
    await withServer(
      (_req, res) => {
        most = Math.max(most, ++open);
        res.writeHead(200, { "Content-Type": "application/json" }).write("[");
        setTimeout(() => {
          open--;
          res.end('{"jsonrpc":"2.0","id":1,"result":true}]');
        }, 50);
      },
      async (client, asked) => {
        const call = { id: 1, method: "getVersion", params: {} };
        const results = await Promise.all(Array.from({ length: 14 }, () => client.batch([call])));
        expect(results).toEqual(Array(14).fill([{ ok: true, index: 1, result: true }]));
        expect(asked()).toBe(14);
      },
    );
    expect(most).toBe(4);
  });

  it("asks nothing more after 5 failures, retries included, and says to wait", async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(503).end("down");
      },
      async (client, asked) => {
        // Three tries each: the third of the second call is refused, which hides no 503.
        await expect(client.call("getTask")).rejects.toMatchObject({ code: 503 });
        await expect(client.call("getTask")).rejects.toMatchObject({ code: 503 });
        expect(asked()).toBe(5);
        await expect(client.call("createTask")).rejects.toThrow("This request was not sent");
        await expect(
          client.batch([{ id: 0, method: "getTask", params: {} }]),
        ).rejects.toBeInstanceOf(RateLimitedError);
        expect(asked()).toBe(5);
      },
    );
  });

  it.each([
    ["breaks off", 5_000],
    ["does not end in time", 30],
  ])("a body that %s is a failure, counted once", async (what, timeoutMs) => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
        res.write('{"result":');
        if (what === "breaks off") setTimeout(() => res.destroy(), 5);
      },
      async (client, asked) => {
        for (let i = 0; i < 5; i++) {
          await expect(client.call("createTask")).rejects.not.toBeInstanceOf(RateLimitedError);
        }
        await expect(client.call("createTask")).rejects.toBeInstanceOf(RateLimitedError);
        expect(asked()).toBe(5);
      },
      { timeoutMs },
    );
  });

  it("an answer that is not JSON is a failure; an error inside the JSON is an answer", async () => {
    let isJson = true;
    await withServer(
      (_req, res) => {
        res.writeHead(200).end(isJson ? '{"id":0,"error":{"code":-32601,"message":"x"}}' : "<html>");
      },
      async (client) => {
        for (let i = 0; i < 10; i++) {
          await expect(client.call("createTask")).rejects.not.toBeInstanceOf(RateLimitedError);
        }
        isJson = false;
        for (let i = 0; i < 5; i++) {
          await expect(client.call("createTask")).rejects.toThrow("non-JSON");
        }
        await expect(client.call("createTask")).rejects.toBeInstanceOf(RateLimitedError);
      },
    );
  });

  it("the wait for its turn is not part of the time limit of a request", async () => {
    await withServer(
      (_req, res) => {
        setTimeout(() => res.end('{"id":0,"error":{"code":1,"message":"answered"}}'), 120);
      },
      async (client) => {
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, () => client.call("createTask")),
        );
        for (const r of results) expect(r).not.toMatchObject({ reason: { name: "TimeoutError" } });
      },
      { timeoutMs: 300 },
    );
  });

  it("without one, sends everything at once as before (HTTP transport)", async () => {
    let open = 0;
    let most = 0;
    await withServer(
      (_req, res) => {
        most = Math.max(most, ++open);
        setTimeout(() => {
          open--;
          res.writeHead(404).end();
        }, 100);
      },
      async (client, asked) => {
        await Promise.allSettled(Array.from({ length: 30 }, () => client.call("getTask")));
        expect(asked()).toBe(30);
      },
      { paced: false },
    );
    expect(most).toBeGreaterThan(4);
  });
});
