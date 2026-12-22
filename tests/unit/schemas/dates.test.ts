/**
 * Unit tests for src/schemas/dates.ts — what the helpers return. What the tools
 * send for it is in tests/unit/tools/task-dates.test.ts and project-dates.test.ts.
 */

import { describe, it, expect } from "vitest";
import { kanboardDateFormatter, parseDate } from "../../../src/schemas/dates.js";
import { ValidationError } from "../../../src/shared/errors.js";

describe("parseDate", () => {
  it.each<[string | number | null | undefined, string | number | null | undefined]>([
    // a wall clock stays a string
    ["2026-11-30", "2026-11-30 00:00"],
    ["2026-11-30T17:05:59", "2026-11-30 17:05"],
    ["1970-01-01", "1970-01-01 00:00"],
    // skipped in Europe/Berlin when clocks go forward: no timezone is known here
    ["2027-03-28 02:30", "2027-03-28 02:30"],
    // an instant becomes epoch seconds
    ["2026-11-30T20:59:00Z", 1_796_072_340],
    [1_796_072_340, 1_796_072_340],
    // no date
    [0, null],
    [null, null],
    [undefined, undefined],
  ])("%j is %j", (input, expected) => {
    expect(parseDate(input)).toBe(expected);
  });

  it.each(["2026-02-30", "2026-11-30T25:00", "soon", Number.NaN, Number.POSITIVE_INFINITY])(
    "%s is a ValidationError that names the field",
    (input) => {
      expect(() => parseDate(input, "end_date")).toThrow(ValidationError);
      expect(() => parseDate(input, "end_date")).toThrow(/'end_date'/);
    },
  );
});

describe("kanboardDateFormatter", () => {
  it("writes an instant as the wall clock of the timezone", () => {
    expect(kanboardDateFormatter("Asia/Tokyo")(1_796_072_340)).toBe("2026-12-01 05:59");
  });

  it("throws for a timezone Intl does not know", () => {
    expect(() => kanboardDateFormatter("Mars/Base")).toThrow(RangeError);
  });
});
