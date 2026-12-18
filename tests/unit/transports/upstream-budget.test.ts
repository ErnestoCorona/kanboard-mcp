/**
 * The budget of Kanboard bytes the requests in flight hold together (T16,
 * finding F1): what is reserved is held, what does not fit is refused and
 * leaves no trace, and whatever happens to a request the budget never goes
 * below zero and never keeps a byte of a request that is over.
 */

import { describe, it, expect } from "vitest";
import { answerCapOf, UpstreamBudget, type UpstreamReservation } from "../../../src/transports/upstream-budget.js";

const MIB = 1024 * 1024;

describe("UpstreamBudget", () => {
  it("is empty at first, and a reservation holds nothing until bytes are reserved", () => {
    const budget = new UpstreamBudget(100);
    const held = budget.open();

    expect(budget.maxBytes).toBe(100);
    expect(budget.heldBytes).toBe(0);
    expect(held.heldBytes).toBe(0);
  });

  it("holds what is reserved, up to exactly its size", () => {
    const budget = new UpstreamBudget(100);
    const held = budget.open();

    expect(held.reserve(60)).toBe(true);
    expect(held.reserve(0)).toBe(true);
    expect(held.reserve(40)).toBe(true);

    expect(held.heldBytes).toBe(100);
    expect(budget.heldBytes).toBe(100);
  });

  it("refuses the bytes that do not fit, and a refused request keeps none of them", () => {
    const budget = new UpstreamBudget(100);
    const first = budget.open();
    const second = budget.open();
    first.reserve(70);

    expect(second.reserve(31)).toBe(false);

    expect(second.heldBytes).toBe(0);
    expect(budget.heldBytes).toBe(70);
    // What fits is still taken afterwards.
    expect(second.reserve(30)).toBe(true);
    expect(budget.heldBytes).toBe(100);
    expect(first.reserve(1)).toBe(false);
    expect(first.heldBytes).toBe(70);
  });

  it("keeps two interleaved requests apart: each releases its own bytes only", () => {
    const budget = new UpstreamBudget(1_000);
    const first = budget.open();
    const second = budget.open();

    first.reserve(100);
    second.reserve(200);
    first.reserve(300);
    second.reserve(50);
    expect([first.heldBytes, second.heldBytes, budget.heldBytes]).toEqual([400, 250, 650]);

    first.release();
    expect([first.heldBytes, second.heldBytes, budget.heldBytes]).toEqual([0, 250, 250]);

    second.release();
    expect([second.heldBytes, budget.heldBytes]).toEqual([0, 0]);
  });

  it("makes room for a request that was refused as soon as another one is over", () => {
    const budget = new UpstreamBudget(100);
    const first = budget.open();
    const second = budget.open();
    first.reserve(80);
    expect(second.reserve(50)).toBe(false);

    first.release();

    expect(second.reserve(50)).toBe(true);
    expect(budget.heldBytes).toBe(50);
  });

  it("gives back the bytes of a dropped answer, and never more than the request holds", () => {
    const budget = new UpstreamBudget(1_000);
    const first = budget.open();
    const second = budget.open();
    first.reserve(100);
    second.reserve(300);

    first.giveBack(40);
    expect([first.heldBytes, budget.heldBytes]).toEqual([60, 360]);

    // More than it holds: all of its own, nothing of the other request.
    first.giveBack(500);
    expect([first.heldBytes, second.heldBytes, budget.heldBytes]).toEqual([0, 300, 300]);

    first.giveBack(1);
    expect(budget.heldBytes).toBe(300);
  });

  it("releases once: a second release, and a release of nothing, change nothing", () => {
    const budget = new UpstreamBudget(1_000);
    const first = budget.open();
    const second = budget.open();
    const idle = budget.open();
    first.reserve(100);
    second.reserve(300);

    first.release();
    first.release();
    idle.release();

    expect(budget.heldBytes).toBe(300);
  });

  it("reserves nothing for a request that is over: bytes that arrive late are refused", () => {
    const budget = new UpstreamBudget(1_000);
    const held = budget.open();
    held.reserve(100);
    held.release();

    expect(held.reserve(10)).toBe(false);
    expect(held.reserve(0)).toBe(false);

    expect(held.heldBytes).toBe(0);
    expect(budget.heldBytes).toBe(0);
  });

  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2])(
    "takes %d for no count of bytes: not reserved, not given back",
    (count) => {
      const budget = new UpstreamBudget(1_000);
      const held = budget.open();
      held.reserve(100);

      expect(held.reserve(count)).toBe(false);
      held.giveBack(count);

      expect(held.heldBytes).toBe(100);
      expect(budget.heldBytes).toBe(100);
    },
  );

  it("works detached from the reservation, as callbacks", () => {
    const budget = new UpstreamBudget(1_000);
    const { reserve, giveBack, release } = budget.open();

    expect(reserve(10)).toBe(true);
    giveBack(4);
    expect(budget.heldBytes).toBe(6);
    release();
    expect(budget.heldBytes).toBe(0);
  });

  it("with a budget of zero refuses every byte", () => {
    const budget = new UpstreamBudget(0);
    const held = budget.open();

    expect(held.reserve(1)).toBe(false);
    expect(held.reserve(0)).toBe(true);
    expect(budget.heldBytes).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("refuses to be built with %d bytes", (maxBytes) => {
    expect(() => new UpstreamBudget(maxBytes)).toThrow(RangeError);
  });

  it("is never negative, never above its size, and always the sum of what its requests hold", () => {
    const budget = new UpstreamBudget(10_000);
    const requests: UpstreamReservation[] = Array.from({ length: 8 }, () => budget.open());
    // A fixed sequence of pseudo-random steps (linear congruential), so a failure can be repeated.
    let seed = 20_261_218;
    const next = (below: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % below;
    };

    for (let step = 0; step < 20_000; step++) {
      const at = next(requests.length);
      const request = requests[at];
      if (request === undefined) throw new Error("no such request");
      const action = next(10);
      if (action < 6) request.reserve(next(3_000));
      else if (action < 8) request.giveBack(next(4_000));
      else if (action < 9) request.release();
      else requests[at] = budget.open(); // the old one is abandoned only after it was released below

      if (action === 9) request.release();
      const sum = requests.reduce((total, each) => total + each.heldBytes, 0);
      expect(budget.heldBytes).toBe(sum);
      expect(budget.heldBytes).toBeGreaterThanOrEqual(0);
      expect(budget.heldBytes).toBeLessThanOrEqual(budget.maxBytes);
    }

    for (const request of requests) request.release();
    expect(budget.heldBytes).toBe(0);
  });
});

describe("answerCapOf", () => {
  it("is a quarter of the budget, in whole bytes", () => {
    expect(answerCapOf(64 * MIB)).toBe(16 * MIB);
    expect(answerCapOf(8 * MIB)).toBe(2 * MIB);
    expect(answerCapOf(4_001)).toBe(1_000);
    expect(answerCapOf(3)).toBe(0);
  });
});
