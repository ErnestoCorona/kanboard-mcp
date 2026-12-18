/**
 * What `list_my_tasks` without a project costs in memory (0.4.1, specs S48
 * and S49): 36 projects, and a batch of searches whose ONE answer is just
 * under the cap of one answer with the default budget (6 MiB of the 24 MiB of
 * `KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB`).
 *
 * The server runs as its own process from the environment (defaults only),
 * with a heap of 512 MB and `gc` exposed. It reports, when sent SIGUSR2, its
 * heap in use after a full collection, the most heap in use it saw since the
 * last report (sampled every millisecond, before any collection), and its
 * resident memory.
 *
 * - One call, its answer read at once.
 * - Four calls at the same time, their answers not read: four such answers
 *   are what the default budget lets requests hold together.
 *
 * What is held once the answers are built (after a collection) must stay
 * below what the limits state for the budget's worth of answers (24 MiB × 6.1
 * MiB of heap per MiB, with a tenth on top); the most heap in use seen before
 * any collection below the heap in use the limits state for the defaults
 * (328 MiB; how far it gets depends on when the collector runs: 75 to 134
 * MiB above idle were measured for the four calls). Every call must succeed.
 * With `KANBOARD_MCP_PRINT_MEASUREMENTS=1` the numbers are written to
 * stderr; the docs quote them.
 */

import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { startHttpChild } from "./http-child.js";

const MIB = 1024 * 1024;
const DEFAULT_BUDGET_MIB = 24;
/** What the limits state for the default budget's worth of answers, with a tenth on top. */
const STATED_HEAP_FOR_FULL_BUDGET = DEFAULT_BUDGET_MIB * 6.1 * 1.1 * MIB;
/** One answer may have a quarter of the budget. */
const ANSWER_CAP = (DEFAULT_BUDGET_MIB / 4) * MIB;
/** Heap in use the limits state for the defaults: 32 × 5.0 MiB + 24 MiB × 6.1 + 22 MiB (`HttpLimits`). */
const STATED_HEAP_WITH_DEFAULTS = 328 * MIB;

const PROJECTS = 36;
const USER_ID = 7;
const USER = { username: "measure", token: "measure-all-projects-token-0123" };

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const print = process.env["KANBOARD_MCP_PRINT_MEASUREMENTS"] === "1";

function rawProject(id: number): Record<string, unknown> {
  return {
    id: String(id), name: `Project ${String(id)}`, identifier: `P${String(id)}`, description: "", is_active: "1",
    is_public: "0", is_private: "0", token: "", owner_id: "0", default_swimlane: "Default swimlane",
    show_default_swimlane: "1", start_date: "0", end_date: "0", url: "",
  };
}

/** A `searchTasks` row of an open task of the user, with a description of `description`. */
function rawRow(projectId: number, index: number, description: string): Record<string, unknown> {
  const id = projectId * 1000 + index;
  return {
    id: String(id), project_id: String(projectId), title: `Task ${String(id)} Ā of the person`, description,
    is_active: "1", column_id: "1", swimlane_id: "1", owner_id: String(USER_ID), creator_id: "0", category_id: "0",
    color_id: "blue", position: String(index), priority: "0", score: "0", reference: "",
    date_creation: "1700000000", date_modification: "1700000000", date_due: "0", date_started: "0",
    date_moved: "0", date_completed: "0", nb_comments: "0", nb_files: "0", nb_subtasks: "0",
    nb_completed_subtasks: "0", nb_links: "0", time_estimated: "0", time_spent: "0",
    assignee_username: USER.username, assignee_name: "Measure Person", assignee_email: null,
    category_name: null, column_name: "Backlog", swimlane_name: "Default swimlane", project_name: `Project ${String(projectId)}`,
  };
}

/**
 * The rows of each project, so that the answer to the whole batch of 36
 * searches is just under `bytes`. Descriptions are text with one character
 * outside Latin-1 (two bytes per character on the heap).
 */
function rowsPerProject(bytes: number): string[] {
  const perProject = 40;
  const envelope = (rows: string, id: number): string => `{"jsonrpc":"2.0","id":${String(id)},"result":${rows}}`;
  const empty = Array.from({ length: PROJECTS }, (_, p) => envelope(JSON.stringify(Array.from({ length: perProject }, (_, i) => rawRow(p + 1, i + 1, ""))), p + 1));
  const overhead = Buffer.byteLength(`[${empty.join(",")}]`);
  const each = Math.floor((bytes - overhead) / (PROJECTS * perProject));
  const description = `Ā${"lorem ipsum dolor sit amet ".repeat(Math.ceil(each / 27))}`.slice(0, each - 1);
  return Array.from({ length: PROJECTS }, (_, p) =>
    JSON.stringify(Array.from({ length: perProject }, (_, i) => rawRow(p + 1, i + 1, description))),
  );
}

/** A Kanboard for one user in 36 projects; counts the batches of searches it answered. */
function kanboard(rows: string[]): { server: Server; searchBatches: () => number } {
  let searchBatches = 0;
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body = JSON.parse(text) as unknown;
      const calls = (Array.isArray(body) ? body : [body]) as { id: number; method: string; params?: { project_id?: number } }[];
      const answers = calls.map((call) => {
        let result: string;
        switch (call.method) {
          case "getMe":
            result = JSON.stringify({ id: String(USER_ID), username: USER.username, name: "Measure Person", email: "", role: "app-user", is_active: "1" });
            break;
          case "getMyProjects":
            result = JSON.stringify(Array.from({ length: PROJECTS }, (_, p) => rawProject(p + 1)));
            break;
          case "searchTasks":
            result = rows[(call.params?.project_id ?? 1) - 1] ?? "[]";
            break;
          case "getTaskTags":
            result = "{}";
            break;
          default:
            return `{"jsonrpc":"2.0","id":${String(call.id)},"error":{"code":-32601,"message":"Method not found"}}`;
        }
        return `{"jsonrpc":"2.0","id":${String(call.id)},"result":${result}}`;
      });
      if (calls.some((call) => call.method === "searchTasks")) searchBatches++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(Array.isArray(body) ? `[${answers.join(",")}]` : answers[0]);
    });
  });
  return { server, searchBatches: () => searchBatches };
}

const toolCall = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_my_tasks", arguments: {} } });
const wire =
  "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n" +
  `Authorization: Basic ${Buffer.from(`${USER.username}:${USER.token}`).toString("base64")}\r\n` +
  `Content-Length: ${String(Buffer.byteLength(toolCall))}\r\nConnection: close\r\n\r\n${toolCall}`;

/** Send the call on a socket of its own; `read` decides when the answer is taken. */
function send(port: number, paused: boolean): { socket: Socket; answer: Promise<string> } {
  const socket = connect(port, "127.0.0.1", () => {
    socket.write(wire);
  });
  if (paused) socket.pause();
  socket.on("error", () => undefined);
  const answer = new Promise<string>((resolve) => {
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    socket.on("close", () => {
      resolve(text);
    });
  });
  return { socket, answer };
}

/** The tool result of a raw HTTP answer. */
function resultOf(raw: string): { isError?: boolean; structuredContent?: { total: number; tasks: unknown[] } } {
  const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
  return (JSON.parse(body) as { result: { isError?: boolean; structuredContent?: { total: number; tasks: unknown[] } } }).result;
}

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe("list_my_tasks over 36 projects with answers near the cap (default budget)", () => {
  it("stays below what the limits state, and every call within the budget succeeds", async () => {
    const rows = rowsPerProject(ANSWER_CAP - 512 * 1024);
    const batchBytes = Buffer.byteLength(`[${rows.map((r, i) => `{"jsonrpc":"2.0","id":${String(i + 1)},"result":${r}}`).join(",")}]`);
    expect(batchBytes).toBeLessThan(ANSWER_CAP);
    expect(batchBytes).toBeGreaterThan(ANSWER_CAP - MIB);

    const fake = kanboard(rows);
    const kanboardPort = await new Promise<number>((resolve) => {
      fake.server.listen(0, "127.0.0.1", () => {
        resolve((fake.server.address() as AddressInfo).port);
      });
    });
    closers.push(() => {
      fake.server.closeAllConnections();
      fake.server.close();
    });

    const report =
      "data:text/javascript,let peak=0;setInterval(()=>{const u=process.memoryUsage().heapUsed;if(u>peak)peak=u},1).unref();" +
      "process.on('SIGUSR2',()=>{const p=peak;gc();gc();const m=process.memoryUsage();" +
      "process.stderr.write('MEASURE '+m.heapUsed+' '+p+' '+m.rss+' '+process.resourceUsage().maxRSS*1024+'\\n');peak=m.heapUsed})";
    const { port, child, stderr, exited } = await startHttpChild(
      { KANBOARD_URL: `http://127.0.0.1:${String(kanboardPort)}` },
      ["--max-old-space-size=512", "--expose-gc", "--import", report],
    );
    closers.push(() => child.kill("SIGKILL"));

    const measure = async (): Promise<{ live: number; peak: number; rss: number; maxRss: number }> => {
      const seen = stderr().split("MEASURE ").length;
      child.kill("SIGUSR2");
      for (let i = 0; i < 200 && stderr().split("MEASURE ").length === seen; i++) await pause(25);
      const [live, peak, rss, maxRss] = (/MEASURE (\d+) (\d+) (\d+) (\d+)\n[^M]*$/.exec(stderr()) ?? []).slice(1).map(Number);
      return { live: live ?? Number.NaN, peak: peak ?? Number.NaN, rss: rss ?? Number.NaN, maxRss: maxRss ?? Number.NaN };
    };

    const idle = await measure();

    // One call, read at once.
    const one = send(port, false);
    const oneResult = resultOf(await one.answer);
    const afterOne = await measure();

    // Four at once, not read: the budget's worth of such answers.
    const four = Array.from({ length: 4 }, () => send(port, true));
    const before = fake.searchBatches();
    for (let i = 0; i < 400 && fake.searchBatches() < before + 4; i++) await pause(25);
    await pause(1_500);
    const held = await measure();
    for (const { socket } of four) socket.resume();
    const fourResults = (await Promise.all(four.map((f) => f.answer))).map(resultOf);
    const end = await measure();

    expect(exited()).toBe(false);
    for (const result of [oneResult, ...fourResults]) {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent?.total).toBe(PROJECTS * 40);
      expect(result.structuredContent?.tasks).toHaveLength(25);
    }
    expect(held.live - idle.live).toBeLessThan(STATED_HEAP_FOR_FULL_BUDGET);
    expect(afterOne.peak).toBeLessThan(STATED_HEAP_WITH_DEFAULTS);
    expect(held.peak).toBeLessThan(STATED_HEAP_WITH_DEFAULTS);

    if (print) {
      const mib = (n: number): string => (n / MIB).toFixed(1);
      process.stderr.write(
        `\nMEASUREMENTS list_my_tasks, ${String(PROJECTS)} projects, batch answer ${mib(batchBytes)} MiB\n` +
          `idle: live ${mib(idle.live)} rss ${mib(idle.rss)}\n` +
          `one call (read): peak ${mib(afterOne.peak)} (+${mib(afterOne.peak - idle.live)}) live after ${mib(afterOne.live)}\n` +
          `four calls (unread): peak ${mib(held.peak)} (+${mib(held.peak - idle.live)}) live held ${mib(held.live)} (+${mib(held.live - idle.live)}) rss ${mib(held.rss)}\n` +
          `end: live ${mib(end.live)} max rss ${mib(end.maxRss)}\n`,
      );
    }
  }, 60_000);
});
