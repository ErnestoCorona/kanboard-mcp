/**
 * How much a JSON text can parse into, measured on the text itself.
 *
 * `JSON.parse` builds one value for every value in the text: a megabyte of
 * `[[],[],…]` becomes hundreds of thousands of arrays and well over ten times
 * its own size on the heap. The HTTP transport reads the body of a caller it
 * has not authenticated yet, so it measures the text first
 * ({@link checkJsonShape}) and parses only what stays within its limits.
 */

/** Result of {@link checkJsonShape}. */
export type JsonShape = "ok" | "too_many_values" | "too_deep";

const QUOTE = 0x22; // "
const BACKSLASH = 0x5c; // \
const COMMA = 0x2c; // ,
const OPEN_BRACKET = 0x5b; // [
const CLOSE_BRACKET = 0x5d; // ]
const OPEN_BRACE = 0x7b; // {
const CLOSE_BRACE = 0x7d; // }

/**
 * Check, without parsing it, that a JSON text holds at most `maxValues`
 * values and nests its arrays and objects at most `maxDepth` deep.
 *
 * Counted are, outside of strings only: every `{` and `[`, every `,`, plus
 * one. For a valid JSON text that is the number of its values (objects,
 * arrays, strings, numbers, `true`, `false`, `null`; a member's name is not a
 * value) plus the number of its empty objects and arrays, so the count is
 * never below what `JSON.parse` would build. The depth is exact: `[[1]]` is 2
 * deep, a text without array or object 0.
 *
 * A string starts and ends at a `"`; inside it a `\` takes the next character
 * with it (`\"`, `\\`, the `u` of `\u0022`), so no quote ends a string that
 * `JSON.parse` would not end it at, and nothing inside a string is counted.
 *
 * This is a guard, not a validator: a text that is not JSON gets an answer
 * too, and `JSON.parse` remains the one to refuse it. Up to the character at
 * which `JSON.parse` would stop, the count and the depth are those of the
 * text read so far, so a text that passes cannot make `JSON.parse` build
 * more than the limits allow before it fails.
 *
 * One pass over the text, which ends at the first limit that is passed; no
 * allocation.
 *
 * @param text - The text `JSON.parse` would be given.
 * @param maxValues - Most values the text may hold, counted as above.
 * @param maxDepth - Most arrays and objects inside each other.
 * @returns `"ok"`, or the limit that is passed first, reading from the start.
 *
 * @example
 * ```ts
 * checkJsonShape('{"a":[1,2],"b":"x,[y]"}', 5_000, 64); // "ok": 5 counted, 2 deep
 * checkJsonShape("[[[]]]", 5_000, 2); // "too_deep"
 * ```
 */
export function checkJsonShape(text: string, maxValues: number, maxDepth: number): JsonShape {
  let values = 1;
  if (values > maxValues) return "too_many_values";
  let depth = 0;
  let inString = false;
  const length = text.length;

  for (let i = 0; i < length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      // Whatever follows a backslash belongs to the string, a quote included.
      if (code === BACKSLASH) i++;
      else if (code === QUOTE) inString = false;
      continue;
    }
    switch (code) {
      case QUOTE:
        inString = true;
        break;
      case COMMA:
        if (++values > maxValues) return "too_many_values";
        break;
      case OPEN_BRACE:
      case OPEN_BRACKET:
        if (++values > maxValues) return "too_many_values";
        if (++depth > maxDepth) return "too_deep";
        break;
      case CLOSE_BRACE:
      case CLOSE_BRACKET:
        // Never below zero: closing more than was opened is not JSON, and must not buy depth.
        if (depth > 0) depth--;
        break;
      default:
        break;
    }
  }
  return "ok";
}
