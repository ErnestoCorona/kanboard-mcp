/**
 * Credentials of one HTTP request.
 *
 * The HTTP transport accepts exactly one form, the one Kanboard's own JSON-RPC
 * API uses: `Authorization: Basic base64(<username>:<api_token>)`. The server
 * holds no Kanboard credentials of its own, so a request without a well-formed
 * header has no identity and is refused before anything else happens.
 *
 * Whether the username may be Kanboard's application API user (`jsonrpc`) is
 * not decided here: see `admit()` in `./http-shared.ts`.
 */

/** Kanboard credentials as sent by the caller. */
export interface RequestCredentials {
  /** Kanboard username: everything before the first colon. */
  username: string;
  /** Kanboard API token: everything after the first colon. */
  apiToken: string;
}

/**
 * Longest accepted base64 value. 1024 base64 characters decode to 768 bytes,
 * far above a Kanboard username plus a 64-character API token.
 */
export const MAX_CREDENTIALS_LENGTH = 1024;

/**
 * `Basic`, in any case, followed by one standard base64 value (RFC 4648 §4,
 * with padding). Space is the only separator: a tab or any other character
 * makes the header malformed instead of being trimmed away.
 */
const BASIC_HEADER = /^ *basic +([A-Za-z0-9+/]+={0,2}) *$/i;

/** C0 controls, DEL and C1 controls: never part of a username or a token. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * U+FEFF (byte order mark, zero width no-break space): invisible, and never
 * part of a username or a token. Refused wherever it stands, so that
 * `<U+FEFF>jsonrpc` is neither read as `jsonrpc` nor sent on as a name that
 * looks like it.
 */
const BYTE_ORDER_MARK = "\ufeff";

/**
 * `ignoreBOM: true` keeps a leading byte order mark in the decoded text. The
 * default would strip it silently, and the credentials checked here would no
 * longer be the ones the client sent.
 */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Parse an `Authorization: Basic base64(<username>:<api_token>)` header value.
 *
 * Strict on purpose: the base64 value must be canonical (padding included, no
 * stray bits), decode to valid UTF-8 without control characters and without
 * U+FEFF (byte order mark), and contain a
 * colon with a non-empty username before it and a non-empty token after it.
 * The username ends at the first colon, so the token may contain colons.
 *
 * The credentials are only parsed, never checked against Kanboard: wrong
 * credentials are reported by Kanboard on the first tool call (`AUTH_FAILED`).
 *
 * @param header - The raw `Authorization` header value, if any.
 * @returns The credentials, or `null` when the header is missing, uses another
 *   scheme, is not a single valid base64 value of at most
 *   {@link MAX_CREDENTIALS_LENGTH} characters, or decodes to something that is
 *   not `<username>:<api_token>` as described above.
 *
 * @example
 * ```ts
 * parseBasicAuthorization("Basic YWxpY2U6dG9rZW4="); // { username: "alice", apiToken: "token" }
 * parseBasicAuthorization("Bearer abc");             // null
 * ```
 */
export function parseBasicAuthorization(header: string | undefined): RequestCredentials | null {
  if (header === undefined) return null;

  const encoded = BASIC_HEADER.exec(header)?.[1];
  if (encoded === undefined || encoded.length > MAX_CREDENTIALS_LENGTH) return null;

  const bytes = Buffer.from(encoded, "base64");
  // Node's decoder skips what it cannot read; only a value that encodes back to
  // itself is the one the client meant.
  if (bytes.toString("base64") !== encoded) return null;

  let decoded: string;
  try {
    decoded = UTF8.decode(bytes);
  } catch {
    return null;
  }
  if (CONTROL_CHARACTERS.test(decoded) || decoded.includes(BYTE_ORDER_MARK)) return null;

  const colon = decoded.indexOf(":");
  if (colon <= 0 || colon === decoded.length - 1) return null;

  return { username: decoded.slice(0, colon), apiToken: decoded.slice(colon + 1) };
}
