/**
 * Kanboard's search lexer, ported from `app/Core/Filter/Lexer.php` and
 * `LexerBuilder.php` (tag v1.2.59), for the tests of delegated mode.
 *
 * It is the oracle the `me` check is measured against, and it is what the fake
 * Kanboard with ACL (`./fake-kanboard-acl.ts`) searches with. Kept as close to
 * the PHP as JavaScript allows:
 *
 * - an attribute (`assignee:`, case-insensitive) is a token of its own and is
 *   looked for at EVERY position the lexer reaches, also in the middle of a
 *   run of characters (after a quoted string or a date);
 * - the value of an attribute is the token right after it, and only when that
 *   token is a string: a quoted string `"(.*?)"` first, else the run up to the
 *   next whitespace; `"` characters are removed from it. A token that follows
 *   an attribute is consumed whatever it is (`assignee: me` has no value, and
 *   `me` is then free text);
 * - everything else is left over and becomes the value of the default
 *   attribute (`title`).
 *
 * Not a test file itself (no `.test.ts`).
 */

/** Which characters end a run, as the two ways PHP's PCRE can be built decide. */
export type WhitespaceMode = "ascii" | "unicode";

/**
 * The attributes Kanboard's task lexer registers, in registration order:
 * `FilterProvider::createTaskFilter`, `$container['taskLexer']`
 * (`app/ServiceProvider/FilterProvider.php` lines 140-236, tag v1.2.59), each
 * with what the `getAttributes()` of its filter class returns
 * (`app/Filter/<Class>.php`). The number is the line of the `withFilter` call:
 *
 * | line | filter class | attributes |
 * |---|---|---|
 * | 147 | TaskAssigneeFilter | assignee |
 * | 150 | TaskCategoryFilter | category |
 * | 152 | TaskColorFilter | color, colour |
 * | 155 | TaskPriorityFilter | priority |
 * | 156 | TaskColumnFilter | column |
 * | 158 | TaskCommentFilter | comment |
 * | 163 | TaskCreationDateFilter | created |
 * | 167 | TaskCreationDateRangeFilter | createdRange |
 * | 171 | TaskCreatorFilter | creator |
 * | 174 | TaskDescriptionFilter | description, desc |
 * | 176 | TaskDueDateFilter | due |
 * | 180 | TaskStartDateFilter | started |
 * | 184 | TaskCompletionDateFilter | completed |
 * | 188 | TaskCompletionDateRangeFilter | completedRange |
 * | 191 | TaskIdFilter | id |
 * | 193 | TaskLinkFilter | link |
 * | 197 | TaskModificationDateFilter | updated, modified |
 * | 201 | TaskModificationDateRangeFilter | updatedRange, modifiedRange |
 * | 205 | TaskMovedDateFilter | moved |
 * | 209 | TaskMovedDateRangeFilter | movedRange |
 * | 212 | TaskProjectFilter | project |
 * | 213 | TaskReferenceFilter | reference, ref |
 * | 214 | TaskScoreFilter | score, complexity |
 * | 215 | TaskStatusFilter | status |
 * | 217 | TaskSubtaskAssigneeFilter | subtask:assignee |
 * | 221 | TaskSwimlaneFilter | swimlane |
 * | 223 | TaskTagFilter | tag |
 * | 227 | TaskSearchFilter | search |
 * | 232 | TaskTitleFilter | title |
 *
 * 29 filters, 35 attributes. `LexerBuilder::withFilter` adds one token
 * `/^(<attribute>:)/i` per attribute, so the names are written here as the
 * filters return them and matched without regard to case.
 *
 * Of these classes only TaskAssigneeFilter, TaskCreatorFilter and
 * TaskSubtaskAssigneeFilter are given the current user's id (`setCurrentUserId`)
 * and know the value `me`. TaskCommentFilter and TaskSearchFilter are given
 * the current user's application ROLE (which comments count), not an id.
 */
export const TASK_ATTRIBUTES = [
  "assignee",
  "category",
  "color",
  "colour",
  "priority",
  "column",
  "comment",
  "created",
  "createdRange",
  "creator",
  "description",
  "desc",
  "due",
  "started",
  "completed",
  "completedRange",
  "id",
  "link",
  "updated",
  "modified",
  "updatedRange",
  "modifiedRange",
  "moved",
  "movedRange",
  "project",
  "reference",
  "ref",
  "score",
  "complexity",
  "status",
  "subtask:assignee",
  "swimlane",
  "tag",
  "search",
  "title",
] as const;

export type TaskAttribute = (typeof TASK_ATTRIBUTES)[number];

/**
 * The attribute that takes the left-over text: `title`. (For a user who turned
 * on "search in all fields", `FilterProvider` makes `search` the default
 * instead; that changes which filter gets the left-over text, never what an
 * attribute's value is.)
 */
export const DEFAULT_ATTRIBUTE: TaskAttribute = "title";

interface Token {
  match: string;
  token: string;
}

const ASCII_SPACE = "[ \\t\\n\\v\\f\\r]";
const ASCII_NON_SPACE = "[^ \\t\\n\\v\\f\\r]";
/** `\s` of PCRE with UCP: separators, horizontal and vertical whitespace. */
const UNICODE_NON_SPACE = "[^\\p{Z}\\t\\n\\v\\f\\r\\u0085\\u180e]";

const TOKEN_MAPS = new Map<WhitespaceMode, [RegExp, string][]>();

function tokenMap(mode: WhitespaceMode): [RegExp, string][] {
  const known = TOKEN_MAPS.get(mode);
  if (known !== undefined) return known;
  const base: [RegExp, string][] = [
    [new RegExp(`^(${ASCII_SPACE}+)`), "T_WHITESPACE"],
    [/^([<=>]{0,2}[0-9]{4}-[0-9]{2}-[0-9]{2})/, "T_STRING"],
    [/^([<=>]{1,2}[\p{L}\p{N}_]+)/u, "T_STRING"],
    [/^([<=>]{1,2}"[^\n]+")/, "T_STRING"],
    [/^("([^\n]*?)")/, "T_STRING"],
    [new RegExp(`^(${mode === "ascii" ? ASCII_NON_SPACE : UNICODE_NON_SPACE}+)`, "u"), "T_STRING"],
    [/^(#\d+)/, "T_STRING"],
  ];
  // `addToken` puts each new token in front of the map: the last one registered is tried first.
  const attributes = TASK_ATTRIBUTES.map(
    (attribute): [RegExp, string] => [new RegExp(`^(${attribute}:)`, "i"), attribute],
  ).reverse();
  const map = [...attributes, ...base];
  TOKEN_MAPS.set(mode, map);
  return map;
}

/**
 * `Lexer::tokenize` and `Lexer::map`: the values of each attribute of `input`.
 * Left-over text is the single value of {@link DEFAULT_ATTRIBUTE}.
 */
export function tokenizeQuery(input: string, mode: WhitespaceMode = "unicode"): Map<string, string[]> {
  const map = tokenMap(mode);
  const tokens: Token[] = [];
  // PHP walks the input by characters (`mb_substr`), as does iterating code points here.
  let rest = input;
  while (rest.length > 0) {
    let found: Token | undefined;
    for (const [pattern, name] of map) {
      const matched = pattern.exec(rest)?.[1];
      if (matched !== undefined && matched.length > 0) {
        found = { match: matched.replaceAll('"', ""), token: name };
        rest = rest.slice(matched.length);
        break;
      }
    }
    if (found === undefined) return new Map();
    tokens.push(found);
  }

  const values = new Map<string, string[]>();
  let leftOver = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) break;
    if (token.token === "T_STRING" || token.token === "T_WHITESPACE") {
      leftOver += token.match;
      continue;
    }
    // `next($tokens)`: the token after an attribute is consumed, whatever it is.
    const next = tokens[i + 1];
    i++;
    if (next?.token === "T_STRING") {
      values.set(token.token, [...(values.get(token.token) ?? []), next.match]);
    }
  }
  leftOver = leftOver.trim();
  if (leftOver !== "") values.set(DEFAULT_ATTRIBUTE, [leftOver]);
  return values;
}

/** The attributes whose value `me` Kanboard resolves to the API caller. */
export const ME_ATTRIBUTES = ["assignee", "creator", "subtask:assignee"] as const;

/**
 * Whether Kanboard resolves a `me` of `query` to the API caller: one of the
 * values of `assignee:`, `creator:` or `subtask:assignee:` is exactly `me`
 * (the filters compare with `case 'me'`, so case-sensitively).
 */
export function kanboardReadsMe(query: string, mode: WhitespaceMode = "unicode"): boolean {
  const values = tokenizeQuery(query, mode);
  return ME_ATTRIBUTES.some((attribute) => (values.get(attribute) ?? []).includes("me"));
}
