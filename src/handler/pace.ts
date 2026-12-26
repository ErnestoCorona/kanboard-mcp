/**
 * How fast Kanboard is asked over stdio, and when it is left alone.
 *
 * A session can call many tools at once and go on when they fail. On 2026-12-24 that was
 * followed by a lockout: the server that runs Kanboard took no connection from the whole
 * network of the user any more, for any of its services. The rule behind it is not known, so
 * these limits are those of doku-mcp, which asks the same server.
 *
 * What counts is what a guard in front of Kanboard sees: one HTTP request, whether it carries
 * one JSON-RPC call or a batch, and its HTTP status. A JSON-RPC error inside HTTP 200 is an answer.
 */

import type { Logger } from "pino";
import { RateLimitedError, type RateLimitReason } from "../shared/errors.js";

/** Requests that Kanboard works on at the same time, until their answers have been read. */
const AT_ONCE = 4;

/** Requests that go out without waiting, and how long it takes until there is one more. */
const BURST = 20;
const MS_PER_REQUEST = 1_000;

/** Refused requests (400, 401, 403, 404) before a pause, and how long until one is forgotten. */
const REFUSALS = 6;
const MS_PER_REFUSAL = 20_000;
const REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404]);

/** Requests in a row that fail (no connection, no answer in time, 5xx) before a pause. */
const FAILURES = 5;

/** The first pause; each one that follows without an answer between is twice as long. */
const PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 600_000;

/**
 * A request that has to wait this long is refused instead: at once when that is known.
 * Sent much later, a write could happen after its caller has given up and tried again.
 */
const LONGEST_WAIT_MS = 30_000;

/** Why nothing is sent for now. */
type Reason = Exclude<RateLimitReason, "stopped">;

const REASONS: Readonly<Record<Reason, string>> = {
  rate_limited: "Kanboard asked for fewer requests",
  failing: "Kanboard did not answer, or failed, several times in a row",
  refused: "Kanboard refused too many requests in a short time (HTTP 400, 401, 403 or 404)",
  too_many: "too many requests are waiting already",
};

interface Waiting {
  method: string;
  /** How long it has waited, in milliseconds. */
  waited: () => number;
  go: () => void;
  refuse: (error: Error) => void;
}

/**
 * The pace of all requests of one process to Kanboard: few at a time, not too many a
 * minute, and none for a while when they fail. Several processes do not know of each other.
 */
export class Pace {
  readonly #logger: Pick<Logger, "warn">;
  /** In the order in which they came. */
  readonly #waiting = new Set<Waiting>();
  #running = 0;
  /** Requests that may go out now, as of `#asOf`. */
  #tokens = BURST;
  #refusals = 0;
  #asOf = performance.now();
  #failures = 0;
  #pauses = 0;
  #pausedUntil = 0;
  /** Until when the last pause for failures lasts, whatever other pause there is. */
  #failingUntil = 0;
  /** The same for the last pause for refusals. */
  #refusedUntil = 0;
  #reason: Reason = "failing";
  #timer: NodeJS.Timeout | undefined;
  #isStopped = false;

  public constructor(logger: Pick<Logger, "warn">) {
    this.#logger = logger;
  }

  /**
   * Send a request when it is its turn, and note what became of it.
   *
   * @param method - JSON-RPC method, for the error text.
   * @param send - Sends the request and reads its answer to the end: its place is taken until
   *   then. Hands the response to `answered` as soon as there is one, and throws unless the
   *   answer is usable. Not called at all when the request is refused.
   * @param signal - Ends the wait. What `send` throws after that is no failure of Kanboard.
   * @param withdrawn - Ends the wait too, but has no effect once the request is being sent.
   * @throws {RateLimitedError} when it would have to wait too long. Nothing was sent.
   */
  public async run<T>(
    method: string,
    send: (answered: (res: Response) => void) => Promise<T>,
    signal?: AbortSignal,
    withdrawn?: AbortSignal,
  ): Promise<T> {
    const ends = [signal, withdrawn].filter((s) => s !== undefined);
    await this.#turn(method, ends.length > 1 ? AbortSignal.any(ends) : ends[0]);
    let res: Response | undefined;
    try {
      const result = await send((answer) => {
        res = answer;
      });
      this.#answered();
      return result;
    } catch (err) {
      if (signal?.aborted !== true) this.#note(res);
      // The body of an error is not read by the client: it must not keep the connection.
      void res?.body?.cancel().catch(() => undefined);
      throw err;
    } finally {
      this.#running--;
      this.#serve();
    }
  }

  /** The process ends: what still waits is refused, and nothing new is sent. */
  public stop(): void {
    this.#isStopped = true;
    clearTimeout(this.#timer);
    for (const waiting of this.#waiting) waiting.refuse(stopped(waiting.method));
  }

  async #turn(method: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#isStopped) throw stopped(method);
    this.#refill();
    if (this.#waiting.size === 0 && this.#mayGo()) {
      this.#go();
      return;
    }
    const wait = this.#waitFor(this.#waiting.size + 1);
    if (wait >= LONGEST_WAIT_MS) throw this.#refusal(method, wait);
    await new Promise<void>((resolve, reject) => {
      const end = (): void => {
        clearTimeout(tooLong);
        this.#waiting.delete(waiting);
        signal?.removeEventListener("abort", left);
      };
      const left = (): void => {
        end();
        reject(signal?.reason as Error);
      };
      const [since, sinceDate] = [performance.now(), Date.now()];
      const waiting: Waiting = {
        method,
        // Not every system counts the time it sleeps in both clocks.
        waited: () => Math.max(performance.now() - since, Date.now() - sinceDate),
        go: () => {
          end();
          this.#go();
          resolve();
        },
        refuse: (error) => {
          end();
          reject(error);
        },
      };
      // How long those take that are under way cannot be known before.
      const tooLong = setTimeout(() => {
        waiting.refuse(this.#refusal(method, LONGEST_WAIT_MS));
      }, LONGEST_WAIT_MS);
      signal?.addEventListener("abort", left);
      this.#waiting.add(waiting);
      this.#serve();
    });
  }

  #go(): void {
    this.#running++;
    this.#tokens--;
  }

  #hasPlace(): boolean {
    // After a pause for failures, one request finds out whether Kanboard is back.
    return this.#running < (this.#failures >= FAILURES ? 1 : AT_ONCE);
  }

  #mayGo(): boolean {
    // The sum of many small times can be a hair short of a whole request.
    const hasToken = this.#tokens > 0.999;
    return this.#hasPlace() && hasToken && performance.now() >= this.#pausedUntil;
  }

  /** How long the `n`th of those that wait has to wait at least. */
  #waitFor(n: number): number {
    const pause = Math.max(this.#pausedUntil - performance.now(), 0);
    const tokens = Math.min(this.#tokens + pause / MS_PER_REQUEST, BURST);
    return pause + Math.max(n - tokens, 0) * MS_PER_REQUEST;
  }

  /** Let those go whose turn it is, and come back when the next one may. */
  #serve(): void {
    clearTimeout(this.#timer);
    this.#refill();
    for (const waiting of this.#waiting) {
      // After the machine has slept, this can run before the timer of the longest wait.
      if (waiting.waited() >= LONGEST_WAIT_MS) {
        waiting.refuse(this.#refusal(waiting.method, LONGEST_WAIT_MS));
        continue;
      }
      if (!this.#mayGo()) break;
      waiting.go();
    }
    // One that waits for another to end is served when that one does.
    if (this.#waiting.size > 0 && this.#hasPlace()) {
      this.#timer = setTimeout(
        () => {
          this.#serve();
        },
        Math.max(this.#waitFor(1), 10),
      );
    }
  }

  #refill(): void {
    const now = performance.now();
    const passed = now - this.#asOf;
    this.#asOf = now;
    this.#tokens = Math.min(this.#tokens + passed / MS_PER_REQUEST, BURST);
    this.#refusals = Math.max(this.#refusals - passed / MS_PER_REFUSAL, 0);
  }

  /** What a request without a usable answer says about the next ones. */
  #note(res: Response | undefined): void {
    // No answer, one that broke off or is not JSON, or 5xx.
    if (res === undefined || res.ok || res.status >= 500) {
      this.#failed();
    } else if (res.status === 429) {
      this.#pause("rate_limited", retryAfterMs(res.headers.get("Retry-After")) ?? PAUSE_MS);
    } else {
      this.#answered();
      if (!REFUSED.has(res.status)) return;
      this.#refill();
      this.#refusals++;
      if (this.#refusals > REFUSALS - 1) this.#refused();
    }
  }

  #answered(): void {
    this.#failures = 0;
    this.#pauses = 0;
  }

  #failed(): void {
    this.#failures++;
    if (this.#failures < FAILURES) return;
    // Those that were under way when the pause began do not make the next one longer.
    if (performance.now() < this.#failingUntil) return;
    const ms = Math.min(PAUSE_MS * 2 ** this.#pauses, LONGEST_PAUSE_MS);
    this.#failingUntil = performance.now() + ms;
    this.#pauses++;
    this.#pause("failing", ms);
  }

  #refused(): void {
    // Those that were under way when the pause began do not make it longer.
    if (performance.now() < this.#refusedUntil) return;
    this.#refusedUntil = performance.now() + PAUSE_MS;
    this.#pause("refused", PAUSE_MS);
  }

  #pause(reason: Reason, asked: number): void {
    const ms = Math.min(asked, LONGEST_PAUSE_MS);
    const until = performance.now() + ms;
    if (until <= this.#pausedUntil) return;
    this.#pausedUntil = until;
    this.#reason = reason;
    this.#logger.warn({ reason, pause_ms: Math.round(ms) }, "requests to Kanboard are paused");
    let n = 0;
    for (const waiting of this.#waiting) {
      const wait = this.#waitFor(++n);
      if (wait >= LONGEST_WAIT_MS) waiting.refuse(this.#refusal(waiting.method, wait));
    }
  }

  #refusal(method: string, waitMs: number): RateLimitedError {
    const isPaused = performance.now() < this.#pausedUntil;
    const reason = isPaused ? this.#reason : "too_many";
    const seconds = Math.ceil(waitMs / 1_000);
    return new RateLimitedError(
      method,
      `This request was not sent: ${REASONS[reason]}. Going on could get this whole network ` +
        `locked out of the server. Wait ${String(seconds)} seconds before the next call, then ` +
        "make fewer calls at the same time.",
      reason,
    );
  }
}

function stopped(method: string): RateLimitedError {
  return new RateLimitedError(
    method,
    "This request was not sent: the server is shutting down.",
    "stopped",
  );
}

/** `Retry-After` in milliseconds: seconds or a date. `undefined` when it says nothing usable. */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1_000;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}
