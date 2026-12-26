/**
 * PHP with `display_errors` on writes its messages in front of the JSON of an
 * answer (seen with the plugin Customizer, whose `unlink` races between two
 * requests). The call was executed: its answer is read all the same. When the
 * answer of a write cannot be read, the error says that it may be stored.
 *
 * Every rule holds with and without an `answerLimit` (HTTP transport / stdio).
 */

import { describe, it, expect, vi } from "vitest";
import { ApiClient, type AnswerLimit } from "../../../src/handler/api-client.js";
import { Pace } from "../../../src/handler/pace.js";
import { KanboardApiError } from "../../../src/shared/errors.js";
import type { Logger } from "pino";

const SERVER_PATH = "/var/www/kanboard/plugins/Customizer/Plugin.php";
const WARNING =
  "<br />\n<b>Warning</b>:  unlink(plugins/Customizer/Assets/css/userthemes/Github.css): " +
  `No such file or directory in <b>${SERVER_PATH}</b> on line <b>30</b><br />\n`;
const PLAIN_NOTICE = `\nNotice: Undefined index: [{"a"}] in ${SERVER_PATH} on line 30\n`;

const MAYBE_STORED = " The write may be stored: check before a retry";

interface Setup {
  api: ApiClient;
  sent: () => number;
  held: () => number;
  logged: () => string;
}

function setup(limited: boolean, bodies: readonly string[], paced = false): Setup {
  let sent = 0;
  let held = 0;
  const lines: unknown[] = [];
  const log = (...args: unknown[]): void => void lines.push(args);
  const logger = { debug: log, info: log, warn: log, error: log } as unknown as Logger;
  const limit: AnswerLimit = {
    maxBytes: 10_000,
    reserve: (n) => {
      held += n;
      return true;
    },
    giveBack: (n) => {
      held -= n;
    },
  };
  const api = new ApiClient({
    config: { url: "https://kanboard.test", apiToken: "t", mode: "app" },
    logger,
    fetchImpl: vi.fn(() => Promise.resolve(new Response(bodies[Math.min(sent++, bodies.length - 1)]))),
    ...(limited ? { answerLimit: limit } : {}),
    ...(paced ? { pace: new Pace(logger) } : {}),
  });
  return { api, sent: () => sent, held: () => held, logged: () => JSON.stringify(lines) };
}

async function failure(call: Promise<unknown>): Promise<KanboardApiError> {
  const err = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(KanboardApiError);
  return err as KanboardApiError;
}

const write = { id: 0, method: "createTask", params: { title: "a" } };
const write2 = { id: 1, method: "createTask", params: { title: "b" } };

describe.each([
  ["without an answer limit (stdio)", false],
  ["with an answer limit (HTTP transport)", true],
])("a PHP message in front of the answer, %s", (_name, limited) => {
  it.each([
    ["an HTML warning", WARNING],
    ["two of them", WARNING + WARNING],
    ["a plain text notice", PLAIN_NOTICE],
  ])("%s: the result of a write is returned, and it is sent once", async (_what, message) => {
    const t = setup(limited, [`${message}{"jsonrpc":"2.0","result":101,"id":1}`]);

    await expect(t.api.call("createTask", { title: "a" })).resolves.toBe(101);
    expect(t.sent()).toBe(1);
  });

  it("a batch is read, and aligned by id", async () => {
    const t = setup(limited, [`${WARNING}[{"jsonrpc":"2.0","result":102,"id":1},{"jsonrpc":"2.0","result":101,"id":0}]`]);

    await expect(t.api.batch([write, write2])).resolves.toEqual([
      { ok: true, index: 0, result: 101 },
      { ok: true, index: 1, result: 102 },
    ]);
  });

  it.each([
    ["a forged envelope in front, nothing behind", 'x{"jsonrpc":"2.0","result":true,"id":1,"x":{"jsonrpc":"2.0","result":false,"id":1}'],
    ["the start of an envelope inside the message", `${WARNING.replace("unlink(", 'unlink({"jsonrpc":')}{"jsonrpc":"2.0","result":true,"id":1}`],
    ["two answers behind the message", `${WARNING}{"jsonrpc":"2.0","result":false,"id":1}{"jsonrpc":"2.0","result":true,"id":1}`],
  ])("%s is not taken as the answer", async (_what, body) => {
    const t = setup(limited, [body]);

    const err = await failure(t.api.call("createTask"));
    expect(err.message).toBe(`Server returned non-JSON response.${MAYBE_STORED}`);
    expect(t.held()).toBe(0);
  });

  it("a byte order mark in front of the message is read too", async () => {
    const t = setup(limited, [`\uFEFF${WARNING}{"jsonrpc":"2.0","result":"ü","id":1}`]);

    await expect(t.api.call("getTask")).resolves.toBe("ü");
  });

  it("an error of Kanboard is that error", async () => {
    const t = setup(limited, [`${WARNING}{"jsonrpc":"2.0","error":{"code":-32602,"message":"Invalid params"},"id":1}`]);

    const err = await failure(t.api.call("createTask"));
    expect([err.message, err.code]).toEqual(["Invalid params", -32602]);
  });

  it("the answer to another request is not taken", async () => {
    const t = setup(limited, [`${WARNING}{"jsonrpc":"2.0","result":101,"id":7}`]);

    const err = await failure(t.api.call("createTask"));
    expect(err.message).toBe(`Mismatched request id.${MAYBE_STORED}`);
  });

  it("the log says that there was a message, without its text", async () => {
    const t = setup(limited, [`${WARNING}{"jsonrpc":"2.0","result":true,"id":1}`]);

    await t.api.call("updateTask", { id: 1 });
    expect(t.logged()).toContain("display_errors");
    expect(t.logged()).not.toContain(SERVER_PATH);
  });

  it.each([
    ["only the message", WARNING],
    ["an answer cut off after the message", `${WARNING}{"jsonrpc":"2.0","resu`],
    ["text after the answer", `${WARNING}{"jsonrpc":"2.0","result":true,"id":1}<br />`],
  ])("%s: a write says that it may be stored, a read does not, and neither shows the message", async (_what, body) => {
    const t = setup(limited, [body]);

    const written = await failure(t.api.call("createTask"));
    expect([written.message, written.code]).toEqual([`Server returned non-JSON response.${MAYBE_STORED}`, -32700]);
    const batch = await failure(t.api.batch([{ id: 0, method: "getTimezone", params: {} }, write2]));
    expect(batch.message).toBe(`Server returned non-JSON response.${MAYBE_STORED}`);
    const read = await failure(t.api.call("getTask"));
    expect(read.message).toBe("Server returned non-JSON response");
    expect(t.sent()).toBe(3);
    expect(t.held()).toBe(0);
  });
});

describe("an answer that is JSON but not the one expected", () => {
  it.each([
    ["no envelope", "null", "Server returned non-JSON response"],
    ["neither result nor error", '{"jsonrpc":"2.0","id":1}', "Server returned non-JSON response"],
    ["a batch", "[]", "Response shape mismatch: expected single envelope, got array"],
  ])("%s: a write says that it may be stored, a read does not", async (_what, body, text) => {
    expect((await failure(setup(false, [body]).api.call("createTask"))).message).toBe(`${text}.${MAYBE_STORED}`);
    expect((await failure(setup(false, [body]).api.call("getTask"))).message).toBe(text);
  });

  it("a single envelope for a batch with a write", async () => {
    const err = await failure(setup(false, ["{}"]).api.batch([write]));
    expect(err.message).toBe(
      `Response shape mismatch: expected array for batch, got single envelope.${MAYBE_STORED}`,
    );
  });

  it("items of a batch: only the writes say it", async () => {
    const read = { id: 2, method: "getTask", params: {} };
    const t = setup(false, ['[{"jsonrpc":"2.0","id":1}]']);

    await expect(t.api.batch([write, write2, read])).resolves.toEqual([
      { ok: false, index: 0, error: { code: -32700, message: `No response for call id 0.${MAYBE_STORED}` } },
      { ok: false, index: 1, error: { code: -32700, message: `Malformed batch response item.${MAYBE_STORED}` } },
      { ok: false, index: 2, error: { code: -32700, message: "No response for call id 2" } },
    ]);
  });
});

describe("the pace", () => {
  it("does not count an answer behind a PHP message as a failure", async () => {
    const t = setup(false, Array.from({ length: 8 }, (_, i) => `${WARNING}{"jsonrpc":"2.0","result":true,"id":${String(i + 1)}}`), true);

    for (let i = 0; i < 8; i++) await expect(t.api.call("updateTask")).resolves.toBe(true);
  });
});
