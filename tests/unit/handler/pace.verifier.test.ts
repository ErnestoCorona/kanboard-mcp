/** Regression tests from the independent verification of the pace: what it did wrong, and rules no test pinned. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import { createHandler, Pace } from "../../../src/handler/index.js";
import { inToolCall } from "../../../src/handler/tool-call.js";
import { KanboardApiError, RateLimitedError, toToolErrorResult } from "../../../src/shared/errors.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";

type Send = (answered: (res: Response) => void) => Promise<unknown>;
let pace: Pace;
let sent: string[];
const warn = vi.fn();
const reply =
  (name: string, status = 200, ms = 0, retryAfter?: string): Send =>
  async (answered) => {
    sent.push(name);
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
    const headers = retryAfter === undefined ? {} : { "Retry-After": retryAfter };
    answered(new Response(null, { status, headers }));
    if (status !== 200) throw new Error(`HTTP ${String(status)}`);
    return status;
  };
const ask = (send: Send): Promise<unknown> => pace.run("getTask", send).catch((err: unknown) => err);
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

describe("the pace", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    warn.mockClear();
    sent = [];
    pace = new Pace({ warn });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("after an idle hour no more than 20 go out without waiting", async () => {
    await pass(3_600_000);
    const all = Array.from({ length: 25 }, (_, i) => ask(reply(String(i))));
    await pass(500);
    expect(sent).toHaveLength(20);
    await pass(5_000);
    await Promise.all(all);
  });

  it("a new request does not overtake one that waits, even when its timer is late", async () => {
    for (let i = 0; i < 20; i++) await ask(reply("x"));
    const first = ask(reply("first"));
    const now = performance.now();
    // One may go by now, but the timer has not fired.
    const clock = vi.spyOn(performance, "now").mockReturnValue(now + 1_500);
    const second = ask(reply("second"));
    clock.mockRestore();
    await pass(5_000);
    await Promise.all([first, second]);
    expect(sent.slice(20)).toEqual(["first", "second"]);
  });

  it("a shorter Retry-After does not end a longer pause", async () => {
    const all = [ask(reply("a", 429, 10, "300")), ask(reply("b", 429, 20, "1"))];
    await pass(20);
    await Promise.all(all);
    await pass(5_000);
    expect(await ask(reply("c"))).toBeInstanceOf(RateLimitedError);
    expect(sent).toEqual(["a", "b"]);
  });

  it.each([
    ["0", 0],
    ["-5", 60_000],
  ])("Retry-After: %s pauses for %i ms", async (value, ms) => {
    await ask(reply("a", 429, 0, value));
    if (ms > 0) {
      expect(await ask(reply("b"))).toBeInstanceOf(RateLimitedError);
      await pass(ms);
    }
    expect(await ask(reply("c"))).toBe(200);
  });

  it.each([
    [19_000, 1],
    [21_000, 0],
  ])("a refusal is forgotten after 20 seconds: the sixth one after %i ms makes %i pauses", async (ms, pauses) => {
    for (let i = 0; i < 5; i++) await ask(reply("x", 403));
    await pass(ms);
    await ask(reply("x", 403));
    expect(warn).toHaveBeenCalledTimes(pauses);
  });

  it("the fifth failure pauses for a minute, also during a short pause for a 429", async () => {
    for (let i = 0; i < 4; i++) await ask(reply("x", 503));
    const all = [ask(reply("429", 429, 10, "2")), ask(reply("fifth", 503, 20))];
    await pass(20);
    await Promise.all(all);
    const next = ask(reply("too early"));
    await pass(3_000);
    expect(sent).not.toContain("too early");
    await pass(60_000);
    await next;
  });

  it.each(["performance", "Date"] as const)(
    "what has waited longer than 30 seconds by %s when the machine wakes up is not sent",
    async (which) => {
      for (let i = 0; i < 20; i++) await ask(reply("x"));
      const late = ask(reply("late"));
      const clock = which === "Date" ? Date : performance;
      const spy = vi.spyOn(clock, "now").mockReturnValue(clock.now() + 3_600_000);
      await pass(1_000); // the timer of the next one fires before the one of the 30 seconds
      spy.mockRestore();
      await pass(30_000);
      expect(await late).toBeInstanceOf(RateLimitedError);
      expect(sent).not.toContain("late");
    },
  );

  it("does not poll while a request waits for others to end", async () => {
    const running = Array.from({ length: 4 }, () => ask(reply("slow", 200, 20_000)));
    const waiting = ask(reply("next"));
    await pass(0);
    expect(vi.getTimerCount()).toBe(5); // the four, and the 30 seconds of the one that waits
    await pass(20_000);
    expect(await Promise.all([...running, waiting])).toEqual(Array(5).fill(200));
  });
});

describe("tools over a paced client", () => {
  const logger = pino({ level: "silent" });
  const config = { url: "http://kanboard.invalid", apiToken: "t", mode: "personal", username: "ana" } as const;
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the first call to a Kanboard that is down still names the network error", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
    const { handler } = createHandler(config, { logger, pace: new Pace(logger) }); // asks getMe, as stdio does
    await handler.getMe().catch(() => undefined);
    await expect(handler.getMyProjects()).rejects.toThrow("Network error: fetch failed");
  });

  it("a read whose retry is refused fails with what Kanboard answered, alone and in a batch", async () => {
    const fetched = vi.fn(() => Promise.resolve(new Response(null, { status: 429 })));
    for (const work of ["call", "batch"] as const) {
      vi.stubGlobal("fetch", fetched.mockClear());
      const { apiClient } = createHandler(config, { logger, eagerGetMe: false, pace: new Pace(logger) });
      const read = (): Promise<unknown> =>
        work === "call" ? apiClient.call("getTask") : apiClient.batch([{ id: 0, method: "getTask", params: {} }]);
      await expect(read()).rejects.toMatchObject({ name: "KanboardApiError", code: 429 });
      // Refused from the start: at once, without the backoff of a retry.
      const begun = performance.now();
      await expect(read()).rejects.toBeInstanceOf(RateLimitedError);
      expect(performance.now() - begun).toBeLessThan(250);
      expect(fetched).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["call", "batch"] as const)("a write of a cancelled call logs no error (%s), unless it was sent", async (work) => {
    let fail = (): void => undefined;
    const fetched = vi.fn(
      () =>
        new Promise((_, reject) => {
          fail = () => { reject(new TypeError("fetch failed")); };
        }),
    );
    vi.stubGlobal("fetch", fetched);
    const log = pino({ level: "silent" });
    const error = vi.spyOn(log, "error");
    const { apiClient } = createHandler(config, { logger: log, eagerGetMe: false, pace: new Pace(log) });
    const write = (signal: AbortSignal): Promise<unknown> =>
      inToolCall(signal, () =>
        work === "call" ? apiClient.call("closeTask") : apiClient.batch([{ id: 0, method: "closeTask", params: {} }]),
      );

    await expect(write(AbortSignal.abort("gone"))).rejects.toThrow("Request cancelled");
    expect(fetched).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();

    const controller = new AbortController();
    const sent = write(controller.signal);
    await vi.waitFor(() => {
      expect(fetched).toHaveBeenCalledTimes(1);
    });
    controller.abort();
    fail();
    await expect(sent).rejects.toThrow("Network error: fetch failed");
    expect(error).toHaveBeenCalledTimes(1);
  });

  const row = (id: number) => ({
    id,
    title: "T",
    date_due: 1700000000,
    project_id: id,
    project_name: "P",
    assignee_username: null,
    assignee_name: null,
    creator_id: 0,
    owner_id: 0,
  });

  it.each([
    ["goes down", 503, 3, "HTTP 503 error"],
    ["asks for fewer requests", 429, 1, "Rate limited"],
  ])("list_overdue_tasks fails when Kanboard %s half-way", async (_what, status, others, message) => {
    let isDown = false;
    vi.stubGlobal("fetch", (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { id: number; method: string };
      if (body.method === "getOverdueTasks") {
        return Promise.resolve(Response.json({ jsonrpc: "2.0", id: body.id, result: [row(1), row(2)] }));
      }
      if (isDown) return Promise.resolve(new Response("down", { status }));
      isDown = true;
      return Promise.resolve(new Response("no", { status: 403 }));
    });
    const { handler, resolvers } = createHandler(config, { logger, eagerGetMe: false, pace: new Pace(logger) });
    const list = listOverdueTasksTool.handler({ scope: "all" }, { handler, resolvers });
    const rest = Promise.allSettled(
      Array.from({ length: others }, async (_, i) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return handler.getTask(i + 1);
      }),
    );
    const err: unknown = await list.catch((e: unknown) => e);
    await rest;
    // What Kanboard answered, not that the retry was not sent any more.
    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).toMatchObject({ name: "KanboardApiError", method: "searchTasks", code: status, message });
    expect(toToolErrorResult(err)).toEqual({
      isError: true,
      content: [{ type: "text", text: `UPSTREAM_ERROR [searchTasks]: ${message}` }],
    });
  });

  it("list_overdue_tasks fails when it is refused from the start because Kanboard is failing", async () => {
    const { handler, resolvers } = createHandler(config, { logger, eagerGetMe: false, pace: new Pace(logger) });
    vi.stubGlobal("fetch", vi.fn());
    vi.spyOn(handler, "getOverdueTasks").mockResolvedValue([row(1), row(2)] as never);
    const { AuthError } = await import("../../../src/shared/errors.js");
    vi.spyOn(handler, "readBatch")
      .mockRejectedValueOnce(new AuthError("searchTasks", "no", { code: 403 }))
      .mockRejectedValue(new RateLimitedError("searchTasks", "not sent", "failing"));
    await expect(listOverdueTasksTool.handler({ scope: "all" }, { handler, resolvers })).rejects.toThrow("not sent");
  });
});
