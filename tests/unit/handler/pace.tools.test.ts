/**
 * What a user of the tools sees of the pace: the real stdio server as a child process,
 * against a Kanboard that is slow, down, or refuses; and the tool code that handles errors.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pino from "pino";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHandler, Pace } from "../../../src/handler/index.js";
import { RateLimitedError, toToolErrorResult } from "../../../src/shared/errors.js";
import { listOverdueTasksTool } from "../../../src/tools/list-overdue-tasks.js";

const logger = pino({ level: "silent" });
const ENTRY = fileURLToPath(new URL("../../../src/index.ts", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

interface Call {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}
/** What Kanboard answers: a status without JSON, or the result of each call. */
type Reply = (call: Call) => number | { result: unknown };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Kanboard that answers after `ms`. A status for one call of a batch is the status of all. */
async function kanboard(reply: Reply, ms = 0) {
  const requests: string[][] = [];
  const load = { open: 0, most: 0 };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const parsed = JSON.parse(body) as Call | Call[];
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      requests.push(calls.map(({ method }) => method));
      load.most = Math.max(load.most, ++load.open);
      setTimeout(() => {
        load.open--;
        const replies = calls.map((call) => ({ id: call.id, reply: reply(call) }));
        const refused = replies.map((r) => r.reply).find((r) => typeof r === "number");
        if (refused !== undefined) {
          res.writeHead(refused).end("no");
          return;
        }
        const answers = replies.map((r) => ({ jsonrpc: "2.0", id: r.id, ...(r.reply as object) }));
        res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
      }, ms);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { url, requests, load };
}

const ME = { id: "7", username: "ana", name: "Ana", email: "", role: "app-user", is_active: "1" };

async function startStdio(url: string): Promise<{ client: Client; pid: number }> {
  const cwd = await mkdtemp(join(tmpdir(), "kanboard-mcp-pace-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", TSX, ENTRY],
    env: { KANBOARD_URL: url, KANBOARD_API_TOKEN: "AAAA1111BBBB2222CCCC3333", KANBOARD_USERNAME: "ana" },
    cwd,
    stderr: "ignore",
  });
  const client = new Client({ name: "pace-test", version: "0" });
  await client.connect(transport);
  cleanups.push(() => client.close());
  if (transport.pid === null) throw new Error("no child");
  return { client, pid: transport.pid };
}

const textOf = (result: unknown): string =>
  (result as { content: { text: string }[] }).content.map(({ text }) => text).join("\n");

describe("the stdio server", () => {
  it("asks Kanboard 4 requests at a time, however many tools are called at once", async () => {
    const fake = await kanboard(({ method }) => ({ result: method === "getMe" ? ME : true }), 100);
    const { client } = await startStdio(fake.url);

    const results = await Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        client.callTool({ name: "close_task", arguments: { task_id: i + 1 } }),
      ),
    );

    expect(results.map(textOf).filter((text) => text.includes("RATE_LIMITED"))).toEqual([]);
    // Every write arrived once.
    expect(fake.requests.flat().filter((method) => method === "closeTask")).toHaveLength(14);
    expect(fake.load.most).toBe(4);
  });

  it("tells the agent to make few calls at once and to stop after several errors", async () => {
    const fake = await kanboard(() => ({ result: ME }));
    const { client } = await startStdio(fake.url);
    expect(client.getInstructions()).toBe(
      "Make few calls at the same time: read one thing after another, and use create_tasks_batch " +
        "for several tasks. After several errors in a row, stop and tell the user instead of trying " +
        "on: the server that runs Kanboard can lock out the user's whole network. RATE_LIMITED means " +
        "that a request was not sent; wait as long as it says.",
    );
  });

  it("leaves Kanboard alone after 5 failures, and every tool says how long to wait", async () => {
    const fake = await kanboard(() => 503);
    const { client } = await startStdio(fake.url);

    const results = await Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        client.callTool({ name: "close_task", arguments: { task_id: i + 1 } }),
      ),
    );
    expect(results.every(({ isError }) => isError === true)).toBe(true);
    // Those under way when the fifth one failed are the only ones beyond it.
    expect(fake.requests.length).toBeLessThanOrEqual(8);

    const before = fake.requests.length;
    const refused = await client.callTool({
      name: "close_task",
      arguments: { task_id: 1 },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(
      /^RATE_LIMITED \[closeTask\]: This request was not sent: Kanboard did not answer, or failed, several times in a row\. .* Wait \d+ seconds before the next call/,
    );
    expect(fake.requests).toHaveLength(before);
  });

  it("ends at SIGTERM without sending the writes that still wait", async () => {
    const fake = await kanboard(({ method }) => ({ result: method === "getMe" ? ME : true }), 1_500);
    const { client, pid } = await startStdio(fake.url);
    const calls = Array.from({ length: 12 }, (_, i) =>
      client.callTool({ name: "close_task", arguments: { task_id: i + 1 } }).catch(() => "gone"),
    );
    await vi.waitFor(() => {
      expect(fake.load.open).toBe(4);
    });
    const before = fake.requests.length;

    const ended = new Promise<void>((resolve) => (client.onclose = resolve));
    process.kill(pid, "SIGTERM");
    await ended;
    await Promise.all(calls);

    expect(fake.requests).toHaveLength(before);
  });
});

describe("a tool call that its client cancels", () => {
  const PROJECT = { id: "1", name: "P", identifier: "", description: "", is_active: "1", is_public: "0", is_private: "0", token: "", owner_id: "0", start_date: "0", end_date: "0", url: "http://kanboard.invalid/1" };
  const COLUMN = { id: "5", title: "C", position: "1", project_id: "1", task_limit: "0", description: "", hide_in_dashboard: "0" };
  const answers: Record<string, unknown> = { getMe: ME, getProjectById: PROJECT, getColumn: COLUMN, createTask: 9, getTimezone: "Europe/Berlin" };
  const answer: Reply = ({ method }) => ({ result: answers[method] ?? true });
  const count = (fake: { requests: string[][] }, method: string): number =>
    fake.requests.flat().filter((m) => m === method).length;

  /** A server whose four places are taken by writes for `ms`. */
  async function busy(ms: number) {
    const fake = await kanboard(answer, ms);
    const { client } = await startStdio(fake.url);
    await vi.waitFor(() => {
      expect([fake.requests.length, fake.load.open]).toEqual([1, 0]);
    }, 5_000);
    const running = Array.from({ length: 4 }, (_, i) =>
      client.callTool({ name: "close_task", arguments: { task_id: i + 1 } }),
    );
    await vi.waitFor(() => {
      expect(fake.load.open).toBe(4);
    });
    const start = (name: string, args: Record<string, unknown>) => {
      const controller = new AbortController();
      const result = client
        .callTool({ name, arguments: args }, undefined, { signal: controller.signal })
        .then(textOf, () => "cancelled");
      return { result, cancel: () => { controller.abort(); } };
    };
    return { fake, running, start };
  }

  it("does not send its write any more when that still waits, and sends those of the others", async () => {
    const { fake, running, start } = await busy(500);
    const calls = Array.from({ length: 6 }, (_, i) => start("reopen_task", { task_id: i + 1 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const { cancel } of calls.slice(0, 4)) cancel();

    const results = await Promise.all(calls.map(({ result }) => result));
    expect(results.slice(0, 4)).toEqual(Array(4).fill("cancelled"));
    expect(results.slice(4).join()).not.toMatch(/_ERROR|RATE_LIMITED/);
    expect((await Promise.all(running)).some(({ isError }) => isError === true)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(count(fake, "openTask")).toBe(2);
    expect(count(fake, "closeTask")).toBe(4);
  });

  it("does not start its write after a read that it waited for", async () => {
    const { fake, running, start } = await busy(300);
    const call = start("update_column", { column_id: 5, title: "D" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    call.cancel();
    await Promise.all(running);
    await new Promise((resolve) => setTimeout(resolve, 900));

    expect(count(fake, "getColumn")).toBe(1);
    expect(count(fake, "updateColumn")).toBe(0);
  });

  it("does not take away a read that another call waits for too", async () => {
    const { fake, start } = await busy(300);
    const first = start("create_task", { project_id: 1, title: "first" });
    const second = start("create_task", { project_id: 1, title: "second" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    first.cancel();

    expect(await second.result).toContain("9");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(count(fake, "createTask")).toBe(1);
  });

  it("does not send its batch any more, whatever dates the tasks have", async () => {
    const { fake, running, start } = await busy(500);
    const calls = [undefined, "2027-01-01 10:00", "2027-01-01T10:00:00Z"].map((date_due) =>
      start("create_tasks_batch", { project_id: 1, tasks: [{ title: "T", date_due }] }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const { cancel } of calls) cancel();
    await Promise.all(running);
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(count(fake, "getTimezone")).toBe(1); // of the instant, read on its own
    expect(count(fake, "createTask")).toBe(0);
  });

  it("still counts as a failure when its write is being sent already and fails", async () => {
    const fake = await kanboard((call) => (call.method === "closeTask" ? 503 : answer(call)), 300);
    const { client } = await startStdio(fake.url);
    await vi.waitFor(() => {
      expect([fake.requests.length, fake.load.open]).toEqual([1, 0]);
    }, 5_000);
    const controller = new AbortController();
    const close = (signal?: AbortSignal) =>
      client
        .callTool({ name: "close_task", arguments: { task_id: 1 } }, undefined, signal && { signal })
        .then(textOf, () => "cancelled");
    const running = Array.from({ length: 4 }, () => close(controller.signal));
    await vi.waitFor(() => {
      expect(fake.load.open).toBe(4);
    });
    controller.abort();
    expect(await Promise.all(running)).toEqual(Array(4).fill("cancelled"));

    expect(await close()).toContain("503"); // the fifth failure in a row
    expect(await close()).toMatch(/^RATE_LIMITED .* failed, several times in a row/);
    expect(count(fake, "closeTask")).toBe(5);
  });
});

describe("a client that closes stdin", () => {
  it("still gets the writes done that wait at that moment", async () => {
    const fake = await kanboard(({ method }) => ({ result: method === "getMe" ? ME : true }), 100);
    const { client } = await startStdio(fake.url);
    const calls = Array.from({ length: 12 }, (_, i) =>
      client.callTool({ name: "close_task", arguments: { task_id: i + 1 } }).catch(() => "closed"),
    );
    await client.close(); // stdin first; a signal only after 2 seconds
    await Promise.all(calls);

    expect(fake.requests.flat().filter((method) => method === "closeTask")).toHaveLength(12);
  });
});

describe("a refused request in the tool code", () => {
  /** A handler whose Kanboard is paused: `failures` requests have failed. */
  async function paused() {
    const fake = await kanboard(() => 500);
    const { handler } = createHandler(
      { url: fake.url, apiToken: "t", mode: "personal", username: "ana" },
      { logger, eagerGetMe: false, pace: new Pace(logger) },
    );
    for (let i = 0; i < 5; i++) await handler.closeTask(1).catch(() => undefined);
    return { fake, handler };
  }

  it("is RATE_LIMITED for a write with a date, named after the write", async () => {
    const { fake, handler } = await paused();
    const err: unknown = await handler
      .createTask({ project_id: 1, title: "x", date_due: "2026-12-31" })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RateLimitedError);
    expect(toToolErrorResult(err).content[0]?.text).toMatch(/^RATE_LIMITED \[createTask\]: This request was not sent/);
    expect(fake.requests).toHaveLength(5);
  });

  it("is not remembered as the answer of getMe", async () => {
    let isDown = true;
    const fake = await kanboard(() => (isDown ? 429 : { result: ME }));
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    cleanups.push(() => {
      clock.mockRestore();
      return Promise.resolve();
    });
    const { handler } = createHandler(
      { url: fake.url, apiToken: "t", mode: "personal", username: "ana" },
      { logger, eagerGetMe: false, pace: new Pace(logger) },
    );
    await handler.closeTask(1).catch(() => undefined);
    const err: unknown = await handler.getMe().catch((e: unknown) => e);
    expect(toToolErrorResult(err).content[0]?.text).toMatch(/^RATE_LIMITED \[getMe\]/);
    expect(fake.requests).toHaveLength(1);

    isDown = false;
    now = 60_000;
    await expect(handler.getMe()).resolves.toMatchObject({ id: 7 });
  });

  it("list_overdue_tasks still lists every task when many projects are refused", async () => {
    const row = (id: number) => ({
      id: String(id),
      title: `T${String(id)}`,
      date_due: "1700000000",
      project_id: String(id),
      project_name: `P${String(id)}`,
      assignee_username: null,
      assignee_name: null,
      creator_id: "0",
      owner_id: "0",
    });
    const ids = Array.from({ length: 9 }, (_, i) => i + 1);
    const fake = await kanboard(({ method }) =>
      method === "getOverdueTasks" ? { result: ids.map(row) } : 403,
    );
    const { handler, resolvers } = createHandler(
      { url: fake.url, apiToken: "t", mode: "personal", username: "ana" },
      { logger, eagerGetMe: false, pace: new Pace(logger) },
    );
    const { structuredContent } = await listOverdueTasksTool.handler(
      { scope: "all" },
      { handler, resolvers },
    );

    expect(structuredContent.tasks).toEqual([]);
    expect(structuredContent.unenriched?.map(({ id }) => id).sort()).toEqual(ids);
    // The list, all projects in one batch, and five projects on their own: six refusals.
    expect(fake.requests).toHaveLength(7);
  });
});
