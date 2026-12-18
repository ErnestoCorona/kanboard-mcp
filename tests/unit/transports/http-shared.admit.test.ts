/**
 * Tests for the admission of a request to `/mcp` (`admit`), and in particular
 * for delegated mode (design section 2, specs S27 and S42): the header
 * `X-Kanboard-On-Behalf-Of-User-Id` is never silently ignored.
 *
 * `admit` reads nothing but the headers, so these cases are decided before a
 * body is read and whatever the JSON-RPC method is. What the server answers
 * with, and that Kanboard is not called, is in `delegation.http.test.ts`.
 */

import { describe, it, expect } from "vitest";
import type { IncomingMessage } from "node:http";
import {
  LEGACY_ON_BEHALF_OF_HEADER,
  ON_BEHALF_OF_HEADER,
  admit,
  foldUsername,
  parseOnBehalfOfUserId,
  type AdmissionPolicy,
  type RequestIdentity,
} from "../../../src/transports/http-shared.js";

const REALM = "kanboard-mcp";
const basic = (username: string, token = "token-0123456789"): string =>
  `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;

function request(headers: Record<string, string | string[] | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const OFF: AdmissionPolicy = { allowedOrigins: [], allowAppMode: false };
const ON: AdmissionPolicy = { allowedOrigins: [], allowAppMode: false, delegation: { users: ["lotse-svc", "second-svc"] } };

function run(
  headers: Record<string, string | string[] | undefined>,
  policy: AdmissionPolicy,
): { result: ReturnType<typeof admit>; identity: RequestIdentity } {
  const identity: RequestIdentity = {};
  return { result: admit(request(headers), policy, identity, REALM), identity };
}

describe("the header names", () => {
  it("are the ones of the contract, in the lower case Node reports them in", () => {
    expect(ON_BEHALF_OF_HEADER).toBe("x-kanboard-on-behalf-of-user-id");
    expect(LEGACY_ON_BEHALF_OF_HEADER).toBe("x-kanboard-on-behalf-of");
  });
});

describe("parseOnBehalfOfUserId", () => {
  it.each([
    ["1", 1],
    ["42", 42],
    ["4711", 4711],
    ["1000000000", 1_000_000_000],
    ["2147483647", 2_147_483_647],
  ])("reads %j as %d", (value, expected) => {
    expect(parseOnBehalfOfUserId(value)).toBe(expected);
  });

  it.each([
    ["empty", ""],
    ["zero", "0"],
    ["negative", "-1"],
    ["a sign", "+1"],
    ["a leading zero", "01"],
    ["a decimal", "1.0"],
    ["an exponent", "1e3"],
    ["hexadecimal", "0x10"],
    ["a word", "abc"],
    ["a username that is all letters and digits", "user42"],
    ["a trailing space", "12 "],
    ["a leading space", " 12"],
    ["a line end", "12\n"],
    ["the header sent twice (Node joins the values)", "12, 12"],
    ["two ids", "12,13"],
    ["one above the largest id", "2147483648"],
    ["eleven digits", "99999999999"],
    ["ten digits above the largest id", "9999999999"],
    ["full-width digits", "１２"],
    ["Arabic-Indic digits", "١٢"],
  ])("refuses %s", (_name, value) => {
    expect(parseOnBehalfOfUserId(value)).toBeNull();
  });

  it.each([
    ["undefined", undefined],
    ["a list of values", ["12", "13"]],
    ["a list with one value", ["12"]],
    ["a number", 12],
    ["null", null],
  ])("refuses %s", (_name, value) => {
    expect(parseOnBehalfOfUserId(value)).toBeNull();
  });
});

describe("admit without a delegation header (modes 1 and 2 preserved)", () => {
  it("admits a personal token exactly as before: no acting user, nothing new in the identity", () => {
    const { result, identity } = run({ authorization: basic("alice") }, OFF);

    expect(result).toEqual({ ok: true, credentials: { username: "alice", apiToken: "token-0123456789" }, mode: "personal" });
    expect(identity).toEqual({ user: "alice" });
  });

  it("admits an account that is not a delegate while delegation is on, exactly as before", () => {
    const { result, identity } = run({ authorization: basic("alice") }, ON);

    expect(result).toEqual({ ok: true, credentials: { username: "alice", apiToken: "token-0123456789" }, mode: "personal" });
    expect(identity).toEqual({ user: "alice" });
  });

  it("keeps the three refusals of before, with their texts and without a reason code", () => {
    const origin = run({ authorization: basic("alice"), origin: "https://evil.example" }, ON);
    const anonymous = run({}, ON);
    const app = run({ authorization: basic("jsonrpc") }, ON);

    expect(origin.result).toEqual({ ok: false, refusal: { status: 403, message: "Forbidden: this Origin is not allowed." } });
    expect(anonymous.result).toMatchObject({ ok: false, refusal: { status: 401 } });
    expect(app.result).toMatchObject({ ok: false, refusal: { status: 403 } });
    expect(JSON.stringify(app.result)).toContain('the application API user \\"jsonrpc\\" is not accepted');
    for (const { identity } of [origin, anonymous, app]) expect(identity).not.toHaveProperty("refused");
  });

  it("admits the application API user when the operator allows it", () => {
    const { result } = run({ authorization: basic("jsonrpc") }, { ...ON, allowAppMode: true });

    expect(result).toMatchObject({ ok: true, mode: "app" });
    expect(result).not.toHaveProperty("onBehalfOf");
  });
});

describe("admit with X-Kanboard-On-Behalf-Of-User-Id", () => {
  it("admits a listed service account with a valid id, and notes both for the access line", () => {
    const { result, identity } = run({ authorization: basic("lotse-svc"), [ON_BEHALF_OF_HEADER]: "4711" }, ON);

    expect(result).toEqual({
      ok: true,
      credentials: { username: "lotse-svc", apiToken: "token-0123456789" },
      mode: "personal",
      onBehalfOf: 4711,
    });
    expect(identity).toEqual({ user: "lotse-svc", onBehalfOf: 4711 });
  });

  it("answers 403 while delegation is off: the header is never ignored", () => {
    const { result, identity } = run({ authorization: basic("lotse-svc"), [ON_BEHALF_OF_HEADER]: "4711" }, OFF);

    expect(result).toMatchObject({ ok: false, refusal: { status: 403, reason: "delegation_disabled" } });
    expect(identity).toEqual({ user: "lotse-svc", refused: "delegation_disabled" });
  });

  it.each([
    ["an account that is not listed", "alice"],
    ["a listed name with something after it", "lotse-svc2"],
    ["a listed name with a blank before it", " lotse-svc"],
  ])("answers 403 to %s", (_name, username) => {
    const { result, identity } = run({ authorization: basic(username), [ON_BEHALF_OF_HEADER]: "4711" }, ON);

    expect(result).toMatchObject({ ok: false, refusal: { status: 403, reason: "not_a_delegate" } });
    expect(identity).toEqual({ user: username, refused: "not_a_delegate" });
  });

  it("answers 403 to the application API user, whatever ALLOW_APP_MODE says and even if it were listed", () => {
    const listed: AdmissionPolicy = { allowedOrigins: [], allowAppMode: true, delegation: { users: ["jsonrpc", "lotse-svc"] } };
    const headers = { authorization: basic("jsonrpc"), [ON_BEHALF_OF_HEADER]: "4711" };

    expect(run(headers, listed).result).toMatchObject({ ok: false, refusal: { status: 403, reason: "not_a_delegate" } });
    expect(run(headers, { ...ON, allowAppMode: true }).result).toMatchObject({
      ok: false,
      refusal: { status: 403, reason: "not_a_delegate" },
    });
    // Without ALLOW_APP_MODE the refusal of the application user comes first, as before.
    const refused = run(headers, ON);
    expect(refused.result).toMatchObject({ ok: false, refusal: { status: 403 } });
    expect(refused.identity).not.toHaveProperty("refused");
  });

  it.each([
    ["not a number", "anna"],
    ["zero", "0"],
    ["negative", "-5"],
    ["sent twice", "4711, 4711"],
    ["empty", ""],
    ["too large", "2147483648"],
    ["a list of values", ["4711", "4712"]],
  ])("answers 400 with a VALIDATION_ERROR when the id is %s", (_name, value) => {
    const { result, identity } = run({ authorization: basic("lotse-svc"), [ON_BEHALF_OF_HEADER]: value }, ON);

    expect(result).toMatchObject({ ok: false, refusal: { status: 400, reason: "on_behalf_of_invalid" } });
    if (!result.ok) expect(result.refusal.message).toMatch(/^VALIDATION_ERROR: /);
    expect(identity).toEqual({ user: "lotse-svc", refused: "on_behalf_of_invalid" });
  });

  it("answers 400 to the old header name, alone or next to the new one: never ignored", () => {
    const alone = run({ authorization: basic("lotse-svc"), [LEGACY_ON_BEHALF_OF_HEADER]: "anna" }, ON);
    const numeric = run({ authorization: basic("lotse-svc"), [LEGACY_ON_BEHALF_OF_HEADER]: "4711" }, ON);
    const both = run(
      { authorization: basic("lotse-svc"), [LEGACY_ON_BEHALF_OF_HEADER]: "anna", [ON_BEHALF_OF_HEADER]: "4711" },
      ON,
    );

    for (const { result, identity } of [alone, numeric, both]) {
      expect(result).toMatchObject({ ok: false, refusal: { status: 400, reason: "on_behalf_of_legacy_header" } });
      if (!result.ok) expect(result.refusal.message).toMatch(/^VALIDATION_ERROR: /);
      expect(identity).toEqual({ user: "lotse-svc", refused: "on_behalf_of_legacy_header" });
    }
  });

  it("answers 403 to the old header name from an account that may not delegate, or while delegation is off", () => {
    expect(run({ authorization: basic("alice"), [LEGACY_ON_BEHALF_OF_HEADER]: "anna" }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 403, reason: "not_a_delegate" },
    });
    expect(run({ authorization: basic("lotse-svc"), [LEGACY_ON_BEHALF_OF_HEADER]: "anna" }, OFF).result).toMatchObject({
      ok: false,
      refusal: { status: 403, reason: "delegation_disabled" },
    });
  });

  it("answers 403 to a listed service account WITHOUT the header: it never gets its own full view", () => {
    const { result, identity } = run({ authorization: basic("lotse-svc") }, ON);

    expect(result).toMatchObject({ ok: false, refusal: { status: 403, reason: "on_behalf_of_missing" } });
    expect(identity).toEqual({ user: "lotse-svc", refused: "on_behalf_of_missing" });
  });

  it("does not treat a listed account as a delegate while delegation is off", () => {
    expect(run({ authorization: basic("lotse-svc") }, OFF).result).toMatchObject({ ok: true, mode: "personal" });
  });

  it("checks in the order Origin, credentials, application user, delegation", () => {
    const header = { [ON_BEHALF_OF_HEADER]: "not-a-number" };

    expect(run({ ...header, authorization: basic("lotse-svc"), origin: "https://evil.example" }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 403, message: "Forbidden: this Origin is not allowed." },
    });
    expect(run({ ...header }, ON).result).toMatchObject({ ok: false, refusal: { status: 401 } });
    expect(run({ ...header, authorization: basic("alice") }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 403, reason: "not_a_delegate" },
    });
    expect(run({ ...header, authorization: basic("lotse-svc") }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 400, reason: "on_behalf_of_invalid" },
    });
  });

  it("never repeats the header value or the token in a refusal", () => {
    const token = "service-token-never-echo-0123456789";
    const refusals = [
      run({ authorization: basic("lotse-svc", token), [ON_BEHALF_OF_HEADER]: "secret-looking-value" }, ON),
      run({ authorization: basic("lotse-svc", token), [LEGACY_ON_BEHALF_OF_HEADER]: "secret-looking-value" }, ON),
      run({ authorization: basic("alice", token), [ON_BEHALF_OF_HEADER]: "secret-looking-value" }, ON),
      run({ authorization: basic("lotse-svc", token) }, ON),
    ];

    for (const { result, identity } of refusals) {
      const text = JSON.stringify([result, identity]);
      expect(text).not.toContain("secret-looking-value");
      expect(text).not.toContain(token);
    }
  });
});

// ---------------------------------------------------------------------------
// Another spelling of a delegate (review finding F1)
// ---------------------------------------------------------------------------

describe("foldUsername: what a MySQL-backed Kanboard may take for the same username", () => {
  it.each([
    ["lotse-svc", "lotse-svc"],
    ["Lotse-Svc", "lotse-svc"],
    ["LOTSE-SVC", "lotse-svc"],
    ["lotse-svc ", "lotse-svc"],
    ["lotse-svc \u00a0\u3000", "lotse-svc"],
    ["l\u00f6tse-svc", "lotse-svc"],
    ["lo\u0308tse-svc", "lotse-svc"],
    ["L\u00d6TSE-SVC", "lotse-svc"],
    ["\uff4c\uff4f\uff54\uff53\uff45-svc", "lotse-svc"],
    ["\u0130stanbul", "istanbul"],
    ["\ufb01n", "fin"],
  ])("%j folds to %j", (name, folded) => {
    expect(foldUsername(name)).toBe(folded);
  });

  it.each([" lotse-svc", "lotse svc", "lotse-svc2", "lotse_svc", "lotse-sv"])("%j does not fold to lotse-svc", (name) => {
    expect(foldUsername(name)).not.toBe("lotse-svc");
  });

  // T18 item 7 (native review of the admission primitives): invisible format characters (\p{Cf}).
  it.each([
    ["a soft hyphen", "lotse\u00ad-svc"],
    ["a zero width space", "lotse-\u200bsvc"],
    ["a zero width non-joiner", "lot\u200cse-svc"],
    ["a zero width joiner", "lotse-svc\u200d"],
    ["a word joiner", "\u2060lotse-svc"],
    ["a zero width no-break space", "lotse\ufeff-svc"],
    ["a left-to-right mark", "\u200elotse-svc"],
    ["a right-to-left mark", "lotse-svc\u200f"],
    ["a bidi embedding and its pop", "\u202alotse-svc\u202c"],
    ["a bidi isolate and its pop", "lotse-\u2066svc\u2069"],
    ["an upper-case name with several of them", "L\u00adOTSE-\u200bSVC\u200e"],
  ])("removes %s: %j folds to lotse-svc", (_name, name) => {
    expect(foldUsername(name)).toBe("lotse-svc");
  });
});

describe("admit: another spelling of a listed delegate", () => {
  const SPELLINGS = ["Lotse-Svc", "LOTSE-SVC", "lotse-svc ", "lotse-svc   ", "Lotse-Svc ", "l\u00f6tse-svc", "lo\u0308tse-svc", "SECOND-SVC"];
  const MESSAGE =
    "Forbidden: this username is another spelling of an account that may only send requests on behalf of a " +
    "Kanboard user. Write the username of the account exactly as it is configured on this server.";

  it.each(SPELLINGS)("%j WITHOUT the header: 403 delegate_spelling, never served as an ordinary account", (username) => {
    const { result, identity } = run({ authorization: basic(username) }, ON);

    expect(result).toEqual({ ok: false, refusal: { status: 403, reason: "delegate_spelling", message: MESSAGE } });
    expect(identity).toEqual({ user: username, refused: "delegate_spelling" });
  });

  // T18 item 7: a listed name with an invisible character inserted. (U+FEFF is refused earlier, as credentials.)
  it.each(["lotse\u00ad-svc", "lotse-\u200bsvc", "lot\u200cse-svc", "lotse-svc\u200d", "\u2060lotse-svc", "\u200elotse-svc", "lotse-svc\u200f", "\u202alotse-svc\u202c", "second-\u2066svc\u2069"])(
    "%j, with an invisible format character: 403 delegate_spelling with and without the header",
    (username) => {
      for (const headers of [{}, { [ON_BEHALF_OF_HEADER]: "4711" }]) {
        const { result, identity } = run({ ...headers, authorization: basic(username) }, ON);

        expect(result).toEqual({ ok: false, refusal: { status: 403, reason: "delegate_spelling", message: MESSAGE } });
        expect(identity).toEqual({ user: username, refused: "delegate_spelling" });
      }
    },
  );

  it("with delegation off, a name with an invisible character is an ordinary account as before", () => {
    expect(run({ authorization: basic("lotse-\u200bsvc") }, OFF).result).toMatchObject({ ok: true, mode: "personal" });
  });

  it.each(SPELLINGS)("%j WITH the header: the same 403, and no acting user", (username) => {
    const { result, identity } = run({ authorization: basic(username), [ON_BEHALF_OF_HEADER]: "4711" }, ON);

    expect(result).toEqual({ ok: false, refusal: { status: 403, reason: "delegate_spelling", message: MESSAGE } });
    expect(identity).toEqual({ user: username, refused: "delegate_spelling" });
  });

  it("comes before every other rule of delegation: an invalid id or the old header name do not change the answer", () => {
    for (const headers of [
      { [ON_BEHALF_OF_HEADER]: "not-a-number" },
      { [LEGACY_ON_BEHALF_OF_HEADER]: "anna" },
      { [LEGACY_ON_BEHALF_OF_HEADER]: "anna", [ON_BEHALF_OF_HEADER]: "4711" },
    ]) {
      expect(run({ ...headers, authorization: basic("Lotse-Svc") }, ON).result).toMatchObject({
        ok: false,
        refusal: { status: 403, reason: "delegate_spelling" },
      });
    }
  });

  it("comes after Origin, credentials and the application API user", () => {
    expect(run({ authorization: basic("Lotse-Svc"), origin: "https://evil.example" }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 403, message: "Forbidden: this Origin is not allowed." },
    });
    // Listed by mistake in another case: the application user is refused as the application user.
    const listed: AdmissionPolicy = { allowedOrigins: [], allowAppMode: false, delegation: { users: ["JsonRpc"] } };
    const refused = run({ authorization: basic("jsonrpc") }, listed);
    expect(refused.result).toMatchObject({ ok: false, refusal: { status: 403 } });
    expect(refused.identity).not.toHaveProperty("refused");
  });

  it("is not applied while delegation is off: there is no list to compare with", () => {
    expect(run({ authorization: basic("Lotse-Svc") }, OFF).result).toMatchObject({ ok: true, mode: "personal" });
    expect(run({ authorization: basic("lotse-svc ") }, OFF).result).toMatchObject({ ok: true, mode: "personal" });
  });

  it("leaves the exact spelling as it was, with and without the header", () => {
    expect(run({ authorization: basic("lotse-svc") }, ON).result).toMatchObject({
      ok: false,
      refusal: { status: 403, reason: "on_behalf_of_missing" },
    });
    expect(run({ authorization: basic("lotse-svc"), [ON_BEHALF_OF_HEADER]: "4711" }, ON).result).toMatchObject({
      ok: true,
      onBehalfOf: 4711,
    });
    expect(run({ authorization: basic("second-svc"), [ON_BEHALF_OF_HEADER]: "4711" }, ON).result).toMatchObject({
      ok: true,
      onBehalfOf: 4711,
    });
  });

  it.each(["alice", "lotse", "lotse-svc2", " lotse-svc", "lotse svc"])(
    "%j, another account, is served without the header as before",
    (username) => {
      expect(run({ authorization: basic(username) }, ON).result).toEqual({
        ok: true,
        credentials: { username, apiToken: "token-0123456789" },
        mode: "personal",
      });
    },
  );

  it("repeats neither the username sent, nor the listed one, nor the token", () => {
    const token = "service-token-never-echo-0123456789";
    const { result } = run({ authorization: basic("LOTSE-SVC", token), [ON_BEHALF_OF_HEADER]: "4711" }, ON);

    const text = JSON.stringify(result);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/lotse-svc/i);
  });
});
