/**
 * How much of Kanboard's answers the requests in flight hold, and the limit to it.
 *
 * The size of a request is bounded by the transport (`HttpLimits`), the size
 * of what Kanboard answers to it is not: a task list of a large project, or
 * the comments of one task, can be megabytes, and a request holds its answers
 * (parsed, and again in the answer built from them) until its response is
 * closed. So the bytes are counted where they arrive (`answerLimit` of the
 * API client), per request, against one budget for the whole server:
 *
 * - a request {@link UpstreamBudget.open | opens} a reservation;
 * - every byte of a Kanboard answer it reads is reserved first; a byte the
 *   budget has no room for is refused, and the client stops reading;
 * - the bytes of an answer that was dropped before it was complete are given
 *   back at once: nothing of it is held;
 * - everything else is released together, when the response of the request
 *   closes. Not earlier: what was parsed from the bytes, and the answer built
 *   from that, live until then.
 *
 * The budget counts bytes as Kanboard sent them (after decompression). What a
 * byte costs on the heap is measured, and stated with the limits of the
 * transport (`HttpLimits` in `./http-shared.ts`).
 */

/** One answer of Kanboard may take this share of the budget: a quarter. */
const ANSWER_SHARE = 4;

/**
 * The largest answer of Kanboard a server with a budget of `budgetBytes`
 * reads: a quarter of the budget, so one answer alone never takes it all.
 */
export function answerCapOf(budgetBytes: number): number {
  return Math.floor(budgetBytes / ANSWER_SHARE);
}

/** What one request holds of the budget. */
export interface UpstreamReservation {
  /** Bytes this request holds right now. */
  readonly heldBytes: number;
  /**
   * Reserve `bytes` more.
   *
   * @returns `false` when the budget has no room for them, when the
   *   reservation was released already, or when `bytes` is not a count; then
   *   nothing was reserved.
   */
  readonly reserve: (bytes: number) => boolean;
  /** Give back `bytes` of what this request holds (at most all of it). */
  readonly giveBack: (bytes: number) => void;
  /**
   * Give back everything and close the reservation: no byte can be reserved
   * with it any more. Calling it again does nothing.
   */
  readonly release: () => void;
}

/**
 * The Kanboard bytes all requests in flight of one server may hold together.
 *
 * @example
 * ```ts
 * const budget = new UpstreamBudget(64 * 1024 * 1024);
 * const held = budget.open();
 * res.once("close", held.release);
 * if (!held.reserve(chunk.byteLength)) stopReading();
 * ```
 */
export class UpstreamBudget {
  /** Most bytes that can be held at the same time. */
  public readonly maxBytes: number;
  #held = 0;

  /**
   * @param maxBytes - The budget in bytes.
   * @throws {RangeError} when `maxBytes` is not a whole number of bytes, zero or more.
   */
  public constructor(maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("the budget of Kanboard bytes in flight must be a whole number of bytes, zero or more");
    }
    this.maxBytes = maxBytes;
  }

  /** Bytes held right now, by all reservations together. Never negative, never above `maxBytes`. */
  public get heldBytes(): number {
    return this.#held;
  }

  /** A reservation for one request. It holds nothing until bytes are reserved with it. */
  public open(): UpstreamReservation {
    let own = 0;
    let open = true;
    const giveBack = (bytes: number): void => {
      if (!Number.isSafeInteger(bytes) || bytes <= 0) return;
      // Never more than this request holds: the count of another request is never touched.
      const back = Math.min(bytes, own);
      own -= back;
      this.#held -= back;
    };
    return {
      get heldBytes(): number {
        return own;
      },
      reserve: (bytes: number): boolean => {
        if (!open || !Number.isSafeInteger(bytes) || bytes < 0) return false;
        if (this.#held + bytes > this.maxBytes) return false;
        own += bytes;
        this.#held += bytes;
        return true;
      },
      giveBack,
      release: (): void => {
        open = false;
        giveBack(own);
      },
    };
  }
}
