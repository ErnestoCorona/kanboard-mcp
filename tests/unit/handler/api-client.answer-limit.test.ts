/**
 * The `answerLimit` option of the API client (T16, finding F1): with it the
 * body of a Kanboard answer is read as a stream and counted, against a cap per
 * answer and against whatever `reserve` stands for (the HTTP transport: the
 * Kanboard bytes all requests in flight hold together). Without it
 * (stdio) an answer of any size is read whole.
 *
 * `fetch` is injected: every answer is a real `Response` over a stream the
 * test feeds chunk by chunk, so it can tell how much of it was read and
 * whether it was cancelled.
 */

import { describe, it, expect, vi } from "vitest";
import { ApiClient, isAnswerTooLarge, type AnswerLimit } from "../../../src/handler/api-client.js";
import { AuthError, KanboardApiError, TimeoutError } from "../../../src/shared/errors.js";
import { createLogger } from "../../../src/shared/logger.js";

const MIB = 1024 * 1024;

const tooLarge = (limit: string): string =>
  `Kanboard's answer is larger than this server reads (limit: ${limit} per answer). ` +
  "Narrow the request: use a search, or a smaller project scope.";
const BUSY =
  "This server is holding too much Kanboard data for other requests right now. " +
  "Repeat the call in a moment; narrow it (a search, a smaller project scope) if it keeps failing.";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A Kanboard answer whose body the test hands out one chunk per read. */
interface FedAnswer {
  response: Response;
  /** How many chunks were asked for so far. */
  pulled: () => number;
  /** Whether the body was cancelled before it ended. */
  cancelled: () => boolean;
}

function fed(chunks: readonly (Uint8Array | Error)[], headers: Record<string, string> = {}, status = 200): FedAnswer {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[pulled];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        pulled++;
        if (chunk instanceof Error) controller.error(chunk);
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    },
    // Nothing is produced ahead of a read: `pulled` is what the client asked for.
    { highWaterMark: 0 },
  );
  return {
    response: new Response(stream, { status, headers: { "Content-Type": "application/json", ...headers } }),
    pulled: () => pulled,
    cancelled: () => cancelled,
  };
}

/** `text` cut into chunks of `size` bytes. */
function chunked(text: string, size: number): Uint8Array[] {
  const all = bytes(text);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < all.length; at += size) chunks.push(all.subarray(at, at + size));
  return chunks;
}

const ok = (id: number, result: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, result });

/** What a limit was asked for, and how much it holds. */
interface Ledger {
  limit: AnswerLimit;
  reserved: number[];
  givenBack: number[];
  held: () => number;
}

function ledger(maxBytes: number, room = Number.POSITIVE_INFINITY): Ledger {
  const reserved: number[] = [];
  const givenBack: number[] = [];
  let held = 0;
  return {
    reserved,
    givenBack,
    held: () => held,
    limit: {
      maxBytes,
      reserve: (count) => {
        reserved.push(count);
        if (held + count > room) return false;
        held += count;
        return true;
      },
      giveBack: (count) => {
        givenBack.push(count);
        held -= count;
      },
    },
  };
}

function client(
  answers: readonly Response[],
  answerLimit?: AnswerLimit,
  signal?: AbortSignal,
): { api: ApiClient; fetchImpl: ReturnType<typeof vi.fn> } {
  let next = 0;
  const fetchImpl = vi.fn(() => {
    const response = answers[next++];
    return response === undefined ? Promise.reject(new Error("no further answer prepared")) : Promise.resolve(response);
  });
  const api = new ApiClient({
    config: { url: "http://kanboard.test", apiToken: "TEST-TOKEN-aaaa1111", mode: "personal", username: "alice" },
    logger: createLogger({ level: "silent" }),
    fetchImpl,
    ...(answerLimit === undefined ? {} : { answerLimit }),
    ...(signal === undefined ? {} : { signal }),
  });
  return { api, fetchImpl };
}

async function failure(promise: Promise<unknown>): Promise<KanboardApiError> {
  const err: unknown = await promise.then(
    () => new Error("the call did not fail"),
    (reason: unknown) => reason,
  );
  if (!(err instanceof KanboardApiError)) throw new Error(`not a KanboardApiError: ${String(err)}`);
  return err;
}

describe("answerLimit: an answer within the limits", () => {
  it("is read chunk by chunk, every chunk reserved with its size, and parsed when it is complete", async () => {
    const text = ok(1, { title: "Ärger mit Ā", rows: [1, 2, 3] });
    const chunks = chunked(text, 7);
    const answer = fed(chunks);
    const books = ledger(1_000);
    const { api, fetchImpl } = client([answer.response], books.limit);

    await expect(api.call("getTask", { task_id: 1 })).resolves.toEqual({ title: "Ärger mit Ā", rows: [1, 2, 3] });

    expect(books.reserved).toEqual(chunks.map((chunk) => chunk.byteLength));
    // The bytes of an answer that was taken stay reserved: whoever gave the limit releases them.
    expect(books.held()).toBe(bytes(text).byteLength);
    expect(books.givenBack).toEqual([]);
    expect(answer.cancelled()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("puts a character together that arrived in two chunks", async () => {
    const text = ok(1, "€uro");
    const all = bytes(text);
    const cut = all.indexOf(0xe2) + 1; // inside the three bytes of the euro sign
    const answer = fed([all.subarray(0, cut), all.subarray(cut)]);
    const { api } = client([answer.response], ledger(1_000).limit);

    await expect(api.call("getVersion")).resolves.toBe("€uro");
  });

  it("accepts an answer of exactly the cap, declared or counted", async () => {
    const text = ok(1, "x".repeat(40));
    const size = bytes(text).byteLength;
    const declared = fed([bytes(text)], { "Content-Length": String(size) });
    const counted = fed(chunked(text, 16));
    const first = client([declared.response], ledger(size).limit);
    const second = client([counted.response], ledger(size).limit);

    await expect(first.api.call("getVersion")).resolves.toBe("x".repeat(40));
    await expect(second.api.call("getVersion")).resolves.toBe("x".repeat(40));
  });

  it("reads a batch the same way", async () => {
    const text = JSON.stringify([
      { jsonrpc: "2.0", id: 2, result: "second" },
      { jsonrpc: "2.0", id: 1, result: "first" },
    ]);
    const answer = fed(chunked(text, 10));
    const books = ledger(1_000);
    const { api } = client([answer.response], books.limit);

    await expect(
      api.batch([
        { id: 1, method: "getVersion", params: {} },
        { id: 2, method: "getMe", params: {} },
      ]),
    ).resolves.toEqual([
      { ok: true, index: 1, result: "first" },
      { ok: true, index: 2, result: "second" },
    ]);
    expect(books.held()).toBe(bytes(text).byteLength);
  });

  it("still retries what was retried before: a 503 before the answer", async () => {
    vi.useFakeTimers();
    try {
      const unavailable = fed([], {}, 503);
      const answer = fed([bytes(ok(2, "1.2.59"))]);
      const { api, fetchImpl } = client([unavailable.response, answer.response], ledger(1_000).limit);

      const result = api.call("getVersion");
      await vi.advanceTimersByTimeAsync(300);

      await expect(result).resolves.toBe("1.2.59");
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("answerLimit: an answer larger than the cap", () => {
  it("is refused by its declared Content-Length before anything is read, and not retried", async () => {
    const answer = fed([bytes(ok(1, "x".repeat(200)))], { "Content-Length": "101" });
    const books = ledger(100);
    // An idempotent method: a failure of the transport would be tried three times.
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err.message).toBe(tooLarge("100 bytes"));
    expect(err).not.toBeInstanceOf(AuthError);
    expect(err).not.toBeInstanceOf(TimeoutError);
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: `UPSTREAM_ERROR [getAllTasks]: ${tooLarge("100 bytes")}` }],
    });
    expect(answer.pulled()).toBe(0);
    expect(answer.cancelled()).toBe(true);
    expect(books.reserved).toEqual([]);
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is refused by the bytes that arrive when no length is declared: reading stops, the body is cancelled", async () => {
    const chunks = chunked(ok(1, "x".repeat(400)), 40);
    const answer = fed(chunks);
    const books = ledger(100);
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.call("getAllComments", { task_id: 101 }));

    expect(err.message).toBe(tooLarge("100 bytes"));
    // 40 + 40 fit, the third chunk would make 120: it is the last one that was asked for.
    expect(answer.pulled()).toBe(3);
    expect(answer.cancelled()).toBe(true);
    expect(books.reserved).toEqual([40, 40]);
    // Nothing of a dropped answer stays reserved.
    expect(books.givenBack).toEqual([80]);
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is refused although it declared a smaller length than it sent", async () => {
    const answer = fed(chunked(ok(1, "x".repeat(400)), 60), { "Content-Length": "50" });
    const books = ledger(100);
    const { api } = client([answer.response], books.limit);

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err.message).toBe(tooLarge("100 bytes"));
    expect(answer.cancelled()).toBe(true);
    expect(books.held()).toBe(0);
  });

  it("names a limit of whole mebibytes as such", async () => {
    const answer = fed([], { "Content-Length": String(16 * MIB + 1) });
    const { api } = client([answer.response], ledger(16 * MIB).limit);

    expect((await failure(api.call("getAllTasks", { project_id: 7 }))).message).toBe(tooLarge("16 MiB"));
  });

  it("fails a batch the same way, without a retry", async () => {
    const answer = fed(chunked("[" + "1,".repeat(300) + "1]", 64));
    const books = ledger(100);
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.batch([{ id: 1, method: "getProjectUserRole", params: { project_id: 1, user_id: 2 } }]));

    expect(err.message).toBe(tooLarge("100 bytes"));
    expect(err.method).toBe("getProjectUserRole");
    expect(answer.cancelled()).toBe(true);
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("answerLimit: reserve refuses", () => {
  it("in the middle of an answer: reading stops there, the body is cancelled, nothing stays reserved, no retry", async () => {
    const chunks = chunked(ok(1, "x".repeat(400)), 50);
    const answer = fed(chunks);
    // The cap would allow the whole answer; there is room for 120 bytes only.
    const books = ledger(10_000, 120);
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.call("getAllComments", { task_id: 101 }));

    expect(err.message).toBe(BUSY);
    expect(err.toMcpToolResult().content[0]?.text).toBe(`UPSTREAM_ERROR [getAllComments]: ${BUSY}`);
    expect(books.reserved).toEqual([50, 50, 50]);
    expect(answer.pulled()).toBe(3);
    expect(answer.cancelled()).toBe(true);
    expect(books.givenBack).toEqual([100]);
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("for the first chunk: nothing was reserved, nothing is given back", async () => {
    const answer = fed(chunked(ok(1, "x".repeat(400)), 50));
    const books = ledger(10_000, 0);
    const { api } = client([answer.response], books.limit);

    expect((await failure(api.call("getAllComments", { task_id: 101 }))).message).toBe(BUSY);
    expect(books.givenBack).toEqual([]);
    expect(books.held()).toBe(0);
  });

  it("works without giveBack: the limit is told nothing, the call fails the same way", async () => {
    const answer = fed(chunked(ok(1, "x".repeat(400)), 50));
    const reserve = vi.fn((count: number) => count < 0);
    const { api } = client([answer.response], { maxBytes: 10_000, reserve });

    expect((await failure(api.call("getAllComments", { task_id: 101 }))).message).toBe(BUSY);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(answer.cancelled()).toBe(true);
  });

  it("fails a batch the same way, without a retry", async () => {
    const answer = fed(chunked("[" + "1,".repeat(300) + "1]", 64));
    const books = ledger(10_000, 100);
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.batch([{ id: 1, method: "getMe", params: {} }]));

    expect(err.message).toBe(BUSY);
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("answerLimit: the dropped answer of a write", () => {
  // Kanboard has answered, so it has executed the write: nothing may invite to repeat it.
  const CHECK = " The write may be stored: check before a retry";
  const TOO_LARGE = `Kanboard's answer is larger than this server reads (limit: 100 bytes per answer).${CHECK}`;
  const NO_ROOM = `This server is holding too much Kanboard data for other requests right now.${CHECK}`;
  const long = (): Uint8Array[] => chunked(ok(1, "x".repeat(400)), 40);

  it.each([
    ["declares that it is too large", { "Content-Length": "101" }, 100, Infinity, TOO_LARGE, true, []],
    ["turns out too large", {}, 100, Infinity, TOO_LARGE, true, [80]],
    ["finds no room", {}, 10_000, 100, NO_ROOM, false, [80]],
  ] as const)("that %s: check before a retry, alone and in a batch with a read", async (_what, headers, max, room, text, isTooLarge, givenBack) => {
    for (const work of ["call", "batch"] as const) {
      const answer = fed(long(), headers);
      const books = ledger(max, room);
      const { api, fetchImpl } = client([answer.response], books.limit);

      const err = await failure(
        work === "call"
          ? api.call("createTask", { title: "t" })
          : api.batch([
              { id: 0, method: "getTimezone", params: {} },
              { id: 1, method: "createTask", params: { title: "t" } },
            ]),
      );

      expect([err.message, err.code]).toEqual([text, undefined]);
      expect(err.toMcpToolResult()).toEqual({
        isError: true,
        content: [{ type: "text", text: `UPSTREAM_ERROR [${work === "call" ? "createTask" : "getTimezone"}]: ${text}` }],
      });
      expect(isAnswerTooLarge(err)).toBe(isTooLarge);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(answer.cancelled()).toBe(true);
      expect(books.givenBack).toEqual(givenBack);
      expect(books.held()).toBe(0);
    }
  });
});

describe("answerLimit: an answer that cannot be used", () => {
  it("that is not JSON fails as without the option, and gives its bytes back", async () => {
    const answer = fed(chunked("<html>not json</html>", 8));
    const books = ledger(1_000);
    const { api, fetchImpl } = client([answer.response], books.limit);

    const err = await failure(api.call("getVersion"));

    expect(err.message).toBe("Server returned non-JSON response");
    expect(err.code).toBe(-32700);
    expect(books.held()).toBe(0);
    expect(books.givenBack).toEqual([21]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // T18 item 8: was "fails as without the option" (`Server returned non-JSON response`, -32700).
  it("that breaks off while it is read is a network error, not retried for a write, and gives its bytes back", async () => {
    const broken = (): FedAnswer => fed([bytes('{"jsonrpc":"2.0",'), new Error("socket hang up")]);
    const books = ledger(1_000);
    const limited = client([broken().response], books.limit);

    const withLimit = await failure(limited.api.call("createTask", { title: "t" }));

    expect(withLimit.message).toBe("Network error: socket hang up");
    expect(withLimit.code).toBeUndefined();
    expect(withLimit).not.toBeInstanceOf(TimeoutError);
    expect(withLimit.toMcpToolResult().content[0]?.text).toBe("UPSTREAM_ERROR [createTask]: Network error: socket hang up");
    expect(books.givenBack).toEqual([17]);
    expect(books.held()).toBe(0);
    expect(limited.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("that breaks off while it is read is not JSON without the option (stdio)", async () => {
    const plain = client([fed([bytes('{"jsonrpc":"2.0",'), new Error("socket hang up")]).response]);

    const without = await failure(plain.api.call("createTask", { title: "t" }));

    expect([without.message, without.code]).toEqual([
      "Server returned non-JSON response. The write may be stored: check before a retry",
      -32700,
    ]);
  });

  it("whose caller is gone while it is read fails as cancelled, and gives its bytes back", async () => {
    const ending = new AbortController();
    const first = bytes('{"jsonrpc":"2.0",');
    let read = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (read++ === 0) {
            controller.enqueue(first);
            return;
          }
          // The caller goes away while the second read is pending.
          ending.abort();
          controller.error(new DOMException("This operation was aborted", "AbortError"));
        },
      },
      { highWaterMark: 0 },
    );
    const books = ledger(1_000);
    const { api, fetchImpl } = client([new Response(stream)], books.limit, ending.signal);

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err.message).toBe("Request cancelled: its caller is gone or the server is shutting down.");
    expect(books.held()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("answerLimit: a caller that is gone", () => {
  it("is told that its call was cancelled, not that the server is busy, when its limit refuses the bytes that still arrive", async () => {
    // The HTTP transport closes the reservation of a request with its response: from then on every byte is refused.
    const ending = new AbortController();
    const answer = fed(chunked(ok(1, "x".repeat(400)), 50));
    const reserve = vi.fn(() => {
      ending.abort();
      return false;
    });
    const { api, fetchImpl } = client([answer.response], { maxBytes: 10_000, reserve }, ending.signal);

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err.message).toBe("Request cancelled: its caller is gone or the server is shutting down.");
    expect(answer.cancelled()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("is told the same when the answer turns out too large after it has gone", async () => {
    const ending = new AbortController();
    const answer = fed(chunked(ok(1, "x".repeat(400)), 50));
    const reserve = vi.fn(() => {
      ending.abort();
      return true;
    });
    const { api } = client([answer.response], { maxBytes: 120, reserve }, ending.signal);

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err.message).toBe("Request cancelled: its caller is gone or the server is shutting down.");
  });
});

// ---------------------------------------------------------------------------
// T18 item 8: a body that stops arriving
// ---------------------------------------------------------------------------

/** A client whose every attempt has `timeoutMs`, with `fetchImpl` as given. */
function timedClient(
  timeoutMs: number,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  answerLimit?: AnswerLimit,
): ApiClient {
  return new ApiClient({
    config: { url: "http://kanboard.test", apiToken: "TEST-TOKEN-aaaa1111", mode: "personal", username: "alice", timeoutMs },
    logger: createLogger({ level: "silent" }),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...(answerLimit === undefined ? {} : { answerLimit }),
  });
}

/** A body that sends `first`, then nothing until the signal of the fetch ends it, as fetch does. */
function stalledAfter(first: Uint8Array, signal: AbortSignal | null | undefined): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(first);
          return;
        }
        return new Promise<void>((resolve) => {
          const stop = (): void => {
            controller.error(signal?.reason);
            resolve();
          };
          if (signal?.aborted === true) stop();
          else signal?.addEventListener("abort", stop, { once: true });
        });
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } });
}

describe("answerLimit: a body that stops arriving (T18, item 8)", () => {
  it("a timeout while the body is read is the same TIMEOUT as a timeout before the headers, not retried, bytes given back", async () => {
    const books = ledger(1_000);
    const midBody = vi.fn((_url: string, init: RequestInit) => Promise.resolve(stalledAfter(bytes('{"jsonrpc":'), init.signal)));
    const beforeHeaders = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            // What fetch rejects with when its signal ends it: the reason, a DOMException "TimeoutError".
            reject(init.signal?.reason as DOMException);
          });
        }),
    );

    // An idempotent read: a transport failure would be tried three times.
    const during = await failure(timedClient(40, midBody, books.limit).call("getAllTasks", { project_id: 7 }));
    const before = await failure(timedClient(40, beforeHeaders, ledger(1_000).limit).call("getAllTasks", { project_id: 7 }));

    expect(during).toBeInstanceOf(TimeoutError);
    expect([during.name, during.method, during.message, during.code]).toEqual([before.name, before.method, before.message, before.code]);
    expect(during.message).toBe("Request timed out after 40ms");
    expect(during.toMcpToolResult()).toEqual(before.toMcpToolResult());
    expect(during.toMcpToolResult().content[0]?.text).toBe("TIMEOUT [getAllTasks]: Request timed out after 40ms");
    expect(midBody).toHaveBeenCalledTimes(1);
    expect(books.givenBack).toEqual([11]);
    expect(books.held()).toBe(0);
  });

  it("a connection that breaks off while the body is read is retried for an idempotent read, like other network errors", async () => {
    const broken = fed([bytes('{"jsonrpc":"2.0",'), Object.assign(new TypeError("terminated"), { cause: new Error("other side closed") })]);
    const whole = fed(chunked(ok(2, [{ id: 1 }]), 5));
    const books = ledger(1_000);
    const { api, fetchImpl } = client([broken.response, whole.response], books.limit);

    await expect(api.call("getAllTasks", { project_id: 7 })).resolves.toEqual([{ id: 1 }]);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The bytes of the broken answer were given back; those of the answer that was taken stay reserved.
    expect(books.givenBack).toEqual([17]);
    expect(books.held()).toBe(bytes(ok(2, [{ id: 1 }])).byteLength);
  });

  it("a connection that breaks off on every attempt ends as a network error after the retries", async () => {
    const brokenAnswer = (): Response => fed([bytes("["), new TypeError("terminated")]).response;
    const books = ledger(1_000);
    const { api, fetchImpl } = client([brokenAnswer(), brokenAnswer(), brokenAnswer()], books.limit);

    const err = await failure(api.batch([{ id: 1, method: "getTask", params: { task_id: 1 } }]));

    expect([err.message, err.code, err.method]).toEqual(["Network error: terminated", undefined, "getTask"]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(books.held()).toBe(0);
  });

  it("a caller that goes away while the body stalls is told it was cancelled: neither a timeout nor a network error", async () => {
    const ending = new AbortController();
    const books = ledger(1_000);
    const fetchImpl = vi.fn((_url: string, init: RequestInit) => {
      setTimeout(() => {
        ending.abort();
      }, 20);
      return Promise.resolve(stalledAfter(bytes("{"), init.signal));
    });
    const api = new ApiClient({
      config: { url: "http://kanboard.test", apiToken: "TEST-TOKEN-aaaa1111", mode: "personal", username: "alice", timeoutMs: 5_000 },
      logger: createLogger({ level: "silent" }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      answerLimit: books.limit,
      signal: ending.signal,
    });

    const err = await failure(api.call("getAllTasks", { project_id: 7 }));

    expect(err).not.toBeInstanceOf(TimeoutError);
    expect(err.message).toBe("Request cancelled: its caller is gone or the server is shutting down.");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(books.held()).toBe(0);
  });

  it("an answer that is too large keeps its own error", async () => {
    const answer = fed(chunked(ok(1, "x".repeat(400)), 40));
    const { api } = client([answer.response], ledger(100).limit);

    const err = await failure(api.call("getAllComments", { task_id: 101 }));

    expect(err.message).toBe(tooLarge("100 bytes"));
    expect(err).not.toBeInstanceOf(TimeoutError);
  });
});

// ---------------------------------------------------------------------------
// T18: an answer that arrives in many small chunks (finding C), and what the transport learns
// ---------------------------------------------------------------------------

describe("answerLimit: many small chunks (T18, finding C)", () => {
  it("an answer in chunks of one byte gives the same result as without the option, every byte reserved once", async () => {
    const text = ok(1, { title: "Ärger mit Ā und €", rows: Array.from({ length: 300 }, (_, i) => ({ id: i, t: "ü" })) });
    const books = ledger(1_000_000);
    const limited = client([fed(chunked(text, 1)).response], books.limit);
    const plain = client([fed([bytes(text)]).response]);

    const expected: unknown = await plain.api.call("getVersion");

    await expect(limited.api.call("getVersion")).resolves.toEqual(expected);
    expect(books.reserved).toHaveLength(bytes(text).byteLength);
    expect(books.held()).toBe(bytes(text).byteLength);
  });

  it("an answer of chunks larger than the first buffer, and one of exactly the cap, are taken whole", async () => {
    const big = ok(1, "y".repeat(300_000));
    const size = bytes(big).byteLength;
    const oneChunk = client([fed([bytes(big)]).response], ledger(size).limit);
    const mixed = client([fed([...chunked(big.slice(0, 10), 1), ...chunked(big.slice(10), 70_000)]).response], ledger(size).limit);

    await expect(oneChunk.api.call("getVersion")).resolves.toBe("y".repeat(300_000));
    await expect(mixed.api.call("getVersion")).resolves.toBe("y".repeat(300_000));
  });
});

describe("answerLimit: accepted (T18, item 5)", () => {
  it("is told once for every answer with a 2xx status, before its body is read, also when the body is then dropped", async () => {
    const accepted = vi.fn();
    const answers = [fed([bytes(ok(1, "a"))]), fed([bytes(ok(2, "b"))]), fed([bytes(ok(3, "x".repeat(400)))])];
    const { api } = client(
      answers.map((a) => a.response),
      { maxBytes: 100, reserve: () => true, accepted },
    );

    await api.call("createComment", {});
    expect(accepted).toHaveBeenCalledTimes(1);
    await api.call("createComment", {});
    await failure(api.call("createComment", {}));

    expect(accepted).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403, 404, 500])("is not told for an answer with status %d", async (status) => {
    const accepted = vi.fn();
    const { api } = client([fed([bytes("{}")], {}, status).response], { maxBytes: 100, reserve: () => true, accepted });

    await failure(api.call("createComment", {}));

    expect(accepted).not.toHaveBeenCalled();
  });

  it("is not told when the request never got an answer", async () => {
    const accepted = vi.fn();
    const { api } = client([], { maxBytes: 100, reserve: () => true, accepted });

    await failure(api.call("createComment", {}));

    expect(accepted).not.toHaveBeenCalled();
  });
});

describe("isAnswerTooLarge (T18, finding B)", () => {
  it("is true for an answer above the cap, declared or counted, single call or batch", async () => {
    const declared = client([fed([], { "Content-Length": "101" }).response], ledger(100).limit);
    const counted = client([fed(chunked(ok(1, "x".repeat(400)), 40)).response], ledger(100).limit);
    const batch = client([fed(chunked("[" + "1,".repeat(300) + "1]", 64)).response], ledger(100).limit);

    expect(isAnswerTooLarge(await failure(declared.api.call("getTask", { task_id: 1 })))).toBe(true);
    expect(isAnswerTooLarge(await failure(counted.api.call("getTask", { task_id: 1 })))).toBe(true);
    expect(isAnswerTooLarge(await failure(batch.api.batch([{ id: 1, method: "getTask", params: {} }])))).toBe(true);
  });

  it("is false for an answer there was no room for, and for any other failure", async () => {
    const busy = client([fed(chunked(ok(1, "x".repeat(400)), 50)).response], ledger(10_000, 0).limit);
    const notJson = client([fed([bytes("<html>")]).response], ledger(1_000).limit);
    const forbidden = client([fed([], {}, 403).response], ledger(1_000).limit);

    expect(isAnswerTooLarge(await failure(busy.api.call("getTask", { task_id: 1 })))).toBe(false);
    expect(isAnswerTooLarge(await failure(notJson.api.call("getTask", { task_id: 1 })))).toBe(false);
    expect(isAnswerTooLarge(await failure(forbidden.api.call("getTask", { task_id: 1 })))).toBe(false);
    expect(isAnswerTooLarge(new KanboardApiError("getTask", tooLarge("100 bytes")))).toBe(false);
    expect(isAnswerTooLarge(undefined)).toBe(false);
  });
});

describe("without answerLimit nothing changes (stdio)", () => {
  it("the answer is read with res.text(): the body is never touched as a stream", async () => {
    const text = vi.fn(() => Promise.resolve(ok(1, "1.2.59")));
    const response = {
      ok: true,
      status: 200,
      headers: new Headers({ "Content-Length": String(900 * MIB) }),
      text,
      get body(): never {
        throw new Error("the body must not be read as a stream without answerLimit");
      },
    };
    const { api } = client([response as unknown as Response]);

    await expect(api.call("getVersion")).resolves.toBe("1.2.59");
    expect(text).toHaveBeenCalledTimes(1);
  });

  it("an answer of any size is taken, whatever length it declares", async () => {
    const result = "x".repeat(3 * MIB);
    const answer = fed(chunked(ok(1, result), 256 * 1024), { "Content-Length": String(900 * MIB) });
    const { api } = client([answer.response]);

    await expect(api.call("getVersion")).resolves.toBe(result);
  });

  it.each([
    ["an object", ok(1, { a: [1, "ü", null], b: { c: false } })],
    ["a byte order mark before the JSON", `\uFEFF${ok(1, "bom")}`],
    ["bytes that are not UTF-8", "@"],
  ])("with the option the same answer gives the same result: %s", async (_name, text) => {
    const body = text === "@" ? [bytes('{"jsonrpc":"2.0","id":1,"result":"a'), Uint8Array.of(0xff), bytes('b"}')] : [bytes(text)];
    const plain = client([fed(body).response]);
    const limited = client([fed(body).response], ledger(10_000).limit);

    const expected: unknown = await plain.api.call("getVersion");

    await expect(limited.api.call("getVersion")).resolves.toEqual(expected);
  });
});
