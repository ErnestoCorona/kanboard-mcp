/**
 * Input-direction date conversion for Kanboard JSON-RPC API.
 *
 * MCP tool inputs accept ISO 8601 strings (from the LLM) or epoch numbers.
 *
 * - Tasks (`date_due`, `date_started`): Kanboard takes a wall-clock string
 *   (`Y-m-d H:i`) and answers `false` to anything else, epoch seconds included.
 *   {@link parseTaskDate} reads the input, {@link kanboardDateFormatter} writes
 *   an instant as such a string.
 * - Projects (`start_date`, `end_date`): sent as epoch seconds, {@link isoToEpoch}.
 *
 * @module schemas/dates
 */

import { ValidationError } from "../shared/errors.js";

/**
 * Converts a tool input date value into Unix epoch seconds for the
 * Kanboard JSON-RPC API.
 *
 * Behavior:
 * - `undefined`  → `undefined`  (field omitted from the request entirely)
 * - `null`       → `null`       (Kanboard accepts null to clear date fields)
 * - `number`     → validated positive integer, returned as-is
 * - `string`     → parsed as ISO 8601 via `new Date(s)`; if invalid → throws
 *                  `ValidationError`; if valid → returns `Math.floor(ms / 1000)`
 *
 * @param input - ISO 8601 string, epoch number, null, or undefined.
 * @param fieldName - Field name used in ValidationError messages.
 * @returns Epoch seconds (number), null, or undefined.
 * @throws {ValidationError} When the input is an unrecognised or invalid string.
 */
export function isoToEpoch(
  input: string | number | null | undefined,
  fieldName = "date",
): number | null | undefined {
  if (input === undefined) return undefined;
  if (input === null) return null;

  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new ValidationError(
        "isoToEpoch",
        `Invalid epoch value for field '${fieldName}': must be a non-negative finite number, got ${String(input)}.`,
      );
    }
    return input;
  }

  // string path — parse as ISO 8601
  const ms = new Date(input).getTime();
  if (Number.isNaN(ms)) {
    throw new ValidationError(
      "isoToEpoch",
      `Invalid date string for field '${fieldName}': '${input}' is not a valid ISO 8601 date.`,
    );
  }
  return Math.floor(ms / 1000);
}

/** What a task date may be, for the `.describe()` of the date fields of the task tools. */
export const TASK_DATE_FORMATS =
  "ISO 8601 string or Unix epoch seconds (integer). " +
  "A date without a time is midnight, and a time without Z or an offset is local time, " +
  "in the timezone of the Kanboard user (if none is set, of the application); " +
  "add Z or an offset (2026-11-30T17:00:00+01:00) for an exact moment. Stored to the minute.";

/** `YYYY-MM-DD`; with a time after `T` or a space; with a time also `Z` or an offset. */
const TASK_DATE =
  /^(?<day>\d{4}-\d{2}-\d{2})(?:[T ](?<time>\d{2}:\d{2})(?::(?<seconds>\d{2})(?:\.\d+)?)?(?<zone>Z|(?<hours>[+-]\d{2})(?::?(?<minutes>\d{2}))?)?)?$/;

/** 9999-12-31T23:59:59Z: Kanboard reads years of four digits. */
const MAX_TASK_EPOCH = 253_402_300_799;

/**
 * Read a task date of a tool input.
 *
 * @param input - ISO 8601 string, epoch seconds, null, or undefined.
 * @param fieldName - Field name used in ValidationError messages.
 * @returns
 * - `string`: a date without `Z` or offset, as Kanboard takes it
 *   (`YYYY-MM-DD HH:MM`; midnight without a time, seconds dropped). It is
 *   Kanboard's wall clock: no timezone is involved here.
 * - `number`: an instant (epoch seconds, or a date with `Z` or an offset), in
 *   epoch seconds. {@link kanboardDateFormatter} makes it a string.
 * - `null`: no date (`null`, or epoch 0, which is how Kanboard stores none).
 * - `undefined`: not given.
 * @throws {ValidationError} for anything else: another format, a day or time
 *   that does not exist, a year before 1970 or an instant after 9999.
 */
export function parseTaskDate(
  input: string | number | null | undefined,
  fieldName = "date",
): string | number | null | undefined {
  if (input === undefined || input === null) return input;

  let epoch: number;
  if (typeof input === "number") {
    epoch = input;
  } else {
    const { day = "", time = "00:00", seconds = "00", zone, hours, minutes = "00" } = TASK_DATE.exec(input)?.groups ?? {};
    const wallClock = `${day}T${time}:${seconds}`;
    const asUtc = Date.parse(`${wallClock}Z`);
    // Date.parse refuses most of what does not exist, but rolls 2026-02-30 over into March.
    const exists = !Number.isNaN(asUtc) && new Date(asUtc).toISOString().startsWith(wallClock);
    epoch = hours === undefined ? asUtc / 1000 : Date.parse(`${wallClock}${hours}:${minutes}`) / 1000;
    if (!exists || Number.isNaN(epoch)) {
      throw new ValidationError(
        "parseTaskDate",
        `Invalid date string for field '${fieldName}': '${input}' is not an existing date in the form ` +
          "YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS], the latter optionally with Z or an offset like +02:00.",
      );
    }
    if (zone === undefined && epoch >= 0) return `${day} ${time}`;
  }

  if (!(epoch >= 0 && epoch <= MAX_TASK_EPOCH)) {
    throw new ValidationError(
      "parseTaskDate",
      `Invalid date for field '${fieldName}': ${String(input)} must lie between 1970 and 9999 (a number is epoch seconds, not milliseconds).`,
    );
  }
  return epoch === 0 ? null : epoch;
}

/**
 * A function that writes an instant (epoch seconds) as the wall clock of
 * `timeZone`, in the format Kanboard takes: `YYYY-MM-DD HH:MM`.
 *
 * Limits of that format: seconds are dropped, and in the hour that is repeated
 * when clocks go back two instants get the same string.
 *
 * @param timeZone - IANA name, e.g. `Europe/Berlin`.
 * @throws {RangeError} When Intl does not know `timeZone`.
 */
export function kanboardDateFormatter(timeZone: string): (epochSeconds: number) => string {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (epochSeconds) => {
    const parts = new Map(format.formatToParts(new Date(epochSeconds * 1000)).map((part) => [part.type, part.value]));
    const get = (type: Intl.DateTimeFormatPartTypes): string => parts.get(type) ?? "";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
  };
}
