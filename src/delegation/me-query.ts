/**
 * `me` in a delegated search (design section 8, specs S31 and S46).
 *
 * Kanboard's search syntax resolves `me` to the API caller in `assignee:`,
 * `creator:` and `subtask:assignee:`. In delegated mode the caller is the
 * service account, so such a query would answer for the wrong person. It is
 * refused; `assigned_to_me: true` is the way to ask for the person's tasks.
 *
 * The check is a pure function over the query text and refuses a SUPERSET of
 * what Kanboard (v1.2.59, `app/Core/Filter/Lexer.php`) reads as `me`:
 *
 * - it looks at EVERY case-insensitive occurrence of `assignee:` and
 *   `creator:` (this covers `subtask:assignee:`), wherever it stands: Kanboard
 *   finds an attribute at every position its lexer reaches, not only at the
 *   start of a word;
 * - at each one it applies BOTH of Kanboard's value rules, whichever Kanboard
 *   itself would use there: the quoted value `"(.*?)"`, and the run of
 *   characters up to the next whitespace with every `"` removed. So
 *   `assignee:"me"`, `assignee:m"e`, `assignee:"me"x` and `assignee:me"` are
 *   all `me`. So are `assignee:"m"e` and `assignee:"me too"`, which Kanboard
 *   reads as `m` and `me too`: the check does not depend on predicting which
 *   rule Kanboard's PCRE picks. The price: a quoted value that starts with the
 *   word `me` is refused too, and such a user has to be searched by another
 *   part of the name or by the user id;
 * - whitespace between the attribute and the value is skipped, although
 *   Kanboard then reads the value as free text (`assignee: me`): refused
 *   rather than guessed;
 * - the value is compared with `me` case-insensitively, although Kanboard
 *   compares exactly;
 * - a run ends at anything any build of PCRE could take for whitespace
 *   (separators, control and format characters), not only at ASCII blanks.
 *
 * A spelling this check missed would give a WRONG answer (the service
 * account's tasks), not a leak: the search runs inside one visible project,
 * and Kanboard has no per-task permission.
 */

import { meNotAvailable } from "./errors.js";

export { ME_NOT_AVAILABLE_MESSAGE } from "./errors.js";

/** The attributes whose `me` is the caller. `subtask:assignee:` ends with the first. */
const ME_ATTRIBUTE = /(?:assignee|creator):/giu;

/**
 * What ends a run: whitespace as JavaScript sees it, every Unicode separator,
 * and every control, format or unassigned character (NEL, the Mongolian vowel
 * separator, a zero width space, a byte order mark, NUL).
 */
const BREAK = /[\s\p{Z}\p{C}]/u;
const LEADING_BREAKS = /^[\s\p{Z}\p{C}]+/u;

/** A quoted value: everything up to the next `"`. */
const QUOTED = /^"([^"]*)"/;

function isMe(value: string): boolean {
  return value.toLowerCase() === "me";
}

/** Whether the text right after an attribute is the value `me`, by the quoted rule or by the run rule. */
function valueIsMe(text: string): boolean {
  const quoted = QUOTED.exec(text)?.[1];
  if (quoted !== undefined && isMe(quoted)) return true;
  // Always the run rule as well: whether Kanboard reads a value as quoted is not predicted here.
  const end = text.search(BREAK);
  const run = end === -1 ? text : text.slice(0, end);
  return isMe(run.replaceAll('"', ""));
}

/**
 * Whether `query` uses `me` as the value of `assignee:`, `creator:` or
 * `subtask:assignee:` in any spelling Kanboard could resolve to the API caller.
 *
 * @example
 * ```ts
 * queryUsesMe('status:open assignee:"me"'); // true
 * queryUsesMe("assignee:melanie");          // false
 * ```
 */
export function queryUsesMe(query: string): boolean {
  for (const match of query.matchAll(ME_ATTRIBUTE)) {
    const rest = query.slice(match.index + match[0].length);
    if (valueIsMe(rest) || valueIsMe(rest.replace(LEADING_BREAKS, ""))) return true;
  }
  return false;
}

/**
 * Refuse a query that uses `me` (see {@link queryUsesMe}).
 *
 * @throws {DelegationError} `VALIDATION_ERROR: ` + {@link ME_NOT_AVAILABLE_MESSAGE}.
 */
export function assertNoMe(query: string): void {
  if (queryUsesMe(query)) throw meNotAvailable();
}
