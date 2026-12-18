/**
 * Unit tests for parsing the `Authorization: Basic base64(<username>:<api_token>)`
 * header of the HTTP transport.
 */

import { describe, it, expect } from "vitest";
import {
  MAX_CREDENTIALS_LENGTH,
  parseBasicAuthorization,
} from "../../../src/transports/http-auth.js";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const basic = (text: string): string => `Basic ${b64(text)}`;

describe("parseBasicAuthorization", () => {
  it("returns the username and API token of a Basic header", () => {
    expect(parseBasicAuthorization(basic("alice:0123456789abcdef"))).toEqual({
      username: "alice",
      apiToken: "0123456789abcdef", // gitleaks:allow — fake token, test fixture
    });
  });

  it.each(["basic", "BASIC", "bAsIc"])("accepts the scheme in any case: %s", (scheme) => {
    expect(parseBasicAuthorization(`${scheme} ${b64("alice:tok")}`)).toEqual({
      username: "alice",
      apiToken: "tok",
    });
  });

  it("accepts surrounding and repeated spaces", () => {
    expect(parseBasicAuthorization(`  Basic   ${b64("alice:tok")}  `)).toEqual({
      username: "alice",
      apiToken: "tok",
    });
  });

  it("splits at the first colon, so the token may contain colons", () => {
    expect(parseBasicAuthorization(basic("alice:x:y:z"))).toEqual({
      username: "alice",
      apiToken: "x:y:z",
    });
  });

  it("decodes UTF-8 usernames", () => {
    expect(parseBasicAuthorization(basic("jürgen:tok"))).toEqual({
      username: "jürgen",
      apiToken: "tok",
    });
  });

  it("keeps other invisible characters as they are: only control characters and U+FEFF are refused", () => {
    expect(parseBasicAuthorization(basic("jsonrpc\u200b:tok"))).toEqual({
      username: "jsonrpc\u200b",
      apiToken: "tok",
    });
  });

  it("keeps the jsonrpc username as it is (the app-mode decision is not made here)", () => {
    expect(parseBasicAuthorization(basic("jsonrpc:tok"))).toEqual({
      username: "jsonrpc",
      apiToken: "tok",
    });
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["the scheme alone", "Basic"],
    ["the scheme and spaces", "Basic   "],
    ["the Bearer scheme", `Bearer ${b64("alice:tok")}`],
    ["the Token scheme", "Token alice:tok"],
    ["a scheme that only starts with Basic", `Basicx ${b64("alice:tok")}`],
    ["raw user:token without base64", "Basic alice:tok"],
    ["a second value after the credentials", `${basic("alice:tok")} extra`],
    ["a tab as separator", `Basic\t${b64("alice:tok")}`],
    ["invalid base64 characters", "Basic YWxp*2U6dG9r"],
    ["base64 without its padding", `Basic ${b64("alice:tok1").replace(/=+$/, "")}`],
    ["base64 with too much padding", `Basic ${b64("alice:tok")}==`],
    ["base64url instead of base64", `Basic ${Buffer.from("a?>:tok~~").toString("base64url")}`],
    ["no colon", basic("alicetok")],
    ["an empty username", basic(":tok")],
    ["an empty token", basic("alice:")],
    ["only a colon", basic(":")],
    ["invalid UTF-8", `Basic ${Buffer.from([0x61, 0x3a, 0xff, 0xfe]).toString("base64")}`],
    ["a control character in the token", basic("alice:to\u0001k")],
    ["a newline in the username", basic("ali\nce:tok")],
    ["a DEL character", basic("alice:tok\u007f")],
    ["a C1 control character", basic("alice:tok\u0085")],
    ["a byte order mark before the username", basic("\ufeffalice:tok")],
    ["a byte order mark before jsonrpc", basic("\ufeffjsonrpc:tok")],
    ["a byte order mark inside the username", basic("ali\ufeffce:tok")],
    ["a byte order mark after the username", basic("alice\ufeff:tok")],
    ["a byte order mark in the token", basic("alice:to\ufeffk")],
    ["a byte order mark as the whole username", basic("\ufeff:tok")],
  ])("returns null for %s", (_name, header) => {
    expect(parseBasicAuthorization(header)).toBeNull();
  });

  it(`accepts base64 credentials of exactly ${String(MAX_CREDENTIALS_LENGTH)} characters`, () => {
    // 768 decoded bytes are 1024 base64 characters without padding.
    const credentials = `alice:${"x".repeat(768 - 6)}`;
    expect(b64(credentials)).toHaveLength(MAX_CREDENTIALS_LENGTH);

    expect(parseBasicAuthorization(basic(credentials))).toEqual({
      username: "alice",
      apiToken: "x".repeat(768 - 6),
    });
  });

  it(`returns null for base64 credentials longer than ${String(MAX_CREDENTIALS_LENGTH)} characters`, () => {
    const credentials = `alice:${"x".repeat(768 - 6 + 1)}`;
    expect(b64(credentials).length).toBeGreaterThan(MAX_CREDENTIALS_LENGTH);

    expect(parseBasicAuthorization(basic(credentials))).toBeNull();
  });
});
