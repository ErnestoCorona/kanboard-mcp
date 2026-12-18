/**
 * Tests for the environment loader of the HTTP transport (`loadHttpEnv`) and
 * the strict boolean flag reader (`readEnvFlag`) it shares with stdio.
 *
 * Every case passes its own env object: `process.env` is never read or changed.
 */

import { describe, it, expect } from "vitest";
import { ConfigError } from "../../../src/shared/errors.js";
import {
  DEFAULT_ALL_PROJECTS_MAX,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_MAX_IN_FLIGHT,
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTP_UPSTREAM_BUDGET_MB,
  loadHttpEnv,
  readEnvFlag,
} from "../../../src/config/http-env.js";
import { DEFAULT_TIMEOUT_MS } from "../../../src/shared/constants.js";

const BASE: NodeJS.ProcessEnv = { KANBOARD_URL: "https://kanboard.example.com" };

/** A credential of the stdio transport; HTTP mode must never read or echo it. */
const STDIO_TOKEN = "stdio-env-token-never-echo-0123456789";

function configError(fn: () => unknown): ConfigError {
  let thrown: unknown;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(ConfigError);
  return thrown as ConfigError;
}

describe("loadHttpEnv", () => {
  it("needs only KANBOARD_URL and applies the defaults", () => {
    expect(loadHttpEnv(BASE)).toEqual({
      KANBOARD_URL: "https://kanboard.example.com",
      LOG_LEVEL: "info",
      KANBOARD_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
      KANBOARD_MCP_HTTP_HOST: "127.0.0.1",
      KANBOARD_MCP_HTTP_PORT: 3001,
      KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: [],
      KANBOARD_MCP_HTTP_ALLOW_APP_MODE: false,
      KANBOARD_MCP_READ_ONLY: false,
      KANBOARD_MCP_HTTP_DELEGATION: false,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: [],
      KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: 60,
      KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: 32,
      KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: 24,
      KANBOARD_MCP_ALL_PROJECTS_MAX: 50,
    });
    expect(DEFAULT_ALL_PROJECTS_MAX).toBe(50);
    expect(DEFAULT_HTTP_MAX_IN_FLIGHT).toBe(32);
    expect(DEFAULT_HTTP_UPSTREAM_BUDGET_MB).toBe(24);
    expect(DEFAULT_HTTP_HOST).toBe("127.0.0.1");
    expect(DEFAULT_HTTP_PORT).toBe(3001);
  });

  it("does not read or return the stdio credentials", () => {
    const env = {
      ...BASE,
      KANBOARD_USERNAME: "alice",
      KANBOARD_API_TOKEN: STDIO_TOKEN,
      KANBOARD_AUTH_MODE: "app",
    };

    const json = JSON.stringify(loadHttpEnv(env));

    expect(json).not.toContain(STDIO_TOKEN);
    expect(json).not.toContain("alice");
    expect(json).not.toContain("KANBOARD_AUTH_MODE");
  });

  it.each([
    ["https://kanboard.example.com/", "https://kanboard.example.com"],
    ["https://kanboard.example.com/kanboard//", "https://kanboard.example.com/kanboard"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080"],
    ["  https://kanboard.example.com  ", "https://kanboard.example.com"],
  ])("reads KANBOARD_URL %j as %j", (value, expected) => {
    expect(loadHttpEnv({ KANBOARD_URL: value }).KANBOARD_URL).toBe(expected);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["not a URL", "kanboard.example.com"],
    ["another scheme", "ftp://kanboard.example.com"],
    ["with credentials", `https://alice:${STDIO_TOKEN}@kanboard.example.com`],
    ["with a query", "https://kanboard.example.com/?a=1"],
    ["with a fragment", "https://kanboard.example.com/#x"],
  ])("rejects a KANBOARD_URL that is %s, without echoing it", (_name, value) => {
    const err = configError(() => loadHttpEnv({ KANBOARD_URL: value }));

    expect(err.message).toContain("KANBOARD_URL");
    expect(err.message).not.toContain(STDIO_TOKEN);
    if (value !== undefined && value !== "") expect(err.message).not.toContain(value);
  });

  it("reads host, port, log level and timeout", () => {
    expect(
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_HOST: "0.0.0.0",
        KANBOARD_MCP_HTTP_PORT: "8080",
        LOG_LEVEL: "debug",
        KANBOARD_TIMEOUT_MS: "2500",
      }),
    ).toMatchObject({
      KANBOARD_MCP_HTTP_HOST: "0.0.0.0",
      KANBOARD_MCP_HTTP_PORT: 8080,
      LOG_LEVEL: "debug",
      KANBOARD_TIMEOUT_MS: 2500,
    });
  });

  it("treats empty optional variables as unset", () => {
    expect(
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_HOST: "",
        KANBOARD_MCP_HTTP_PORT: "",
        KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: "",
        KANBOARD_MCP_HTTP_ALLOW_APP_MODE: "",
        KANBOARD_MCP_READ_ONLY: "",
        LOG_LEVEL: "",
        KANBOARD_TIMEOUT_MS: "",
        KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: "",
        KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: "",
        KANBOARD_MCP_ALL_PROJECTS_MAX: "",
      }),
    ).toEqual(loadHttpEnv(BASE));
  });

  it.each([
    ["1", 1],
    ["36", 36],
    ["50", 50],
    ["199", 199],
    ["200", 200],
  ])("reads KANBOARD_MCP_ALL_PROJECTS_MAX=%j as %d", (value, expected) => {
    expect(loadHttpEnv({ ...BASE, KANBOARD_MCP_ALL_PROJECTS_MAX: value }).KANBOARD_MCP_ALL_PROJECTS_MAX).toBe(expected);
  });

  it.each(["0", "201", "1000", "100000000000000000000", "-1", "1.5", "abc", "50x", " ", " 50", "50 ", "+5", "1e2", "0x10", "true", "050", "00", "05"])(
    "rejects KANBOARD_MCP_ALL_PROJECTS_MAX=%j and names the variable, its range and its default",
    (value) => {
      const err = configError(() => loadHttpEnv({ ...BASE, KANBOARD_MCP_ALL_PROJECTS_MAX: value }));
      expect(err.message).toBe(
        "Environment configuration is invalid:\n" +
          "  • KANBOARD_MCP_ALL_PROJECTS_MAX: KANBOARD_MCP_ALL_PROJECTS_MAX must be an integer between 1 and 200 " +
          "(most projects one search over all of a caller's projects covers; default 50)",
      );
    },
  );

  it("changes nothing else of the configuration when KANBOARD_MCP_ALL_PROJECTS_MAX is set", () => {
    const { KANBOARD_MCP_ALL_PROJECTS_MAX: set, ...rest } = loadHttpEnv({ ...BASE, KANBOARD_MCP_ALL_PROJECTS_MAX: "36" });
    const { KANBOARD_MCP_ALL_PROJECTS_MAX: unset, ...base } = loadHttpEnv(BASE);
    expect([set, unset]).toEqual([36, 50]);
    expect(rest).toEqual(base);
  });

  it.each([
    ["1", 1],
    ["16", 16],
    ["32", 32],
    ["64", 64],
    ["256", 256],
  ])("reads KANBOARD_MCP_HTTP_MAX_IN_FLIGHT=%j as %d", (value, expected) => {
    expect(loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: value }).KANBOARD_MCP_HTTP_MAX_IN_FLIGHT).toBe(expected);
  });

  it.each(["0", "257", "1000", "-1", "1.5", "abc", "32x", " ", " 32", "+5", "1e1", "0x10", "true", "05", "032", "00", "0256"])(
    "rejects KANBOARD_MCP_HTTP_MAX_IN_FLIGHT=%j and names the variable and its range",
    (value) => {
      const err = configError(() => loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: value }));
      expect(err.message).toContain(
        "KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: KANBOARD_MCP_HTTP_MAX_IN_FLIGHT must be an integer between 1 and 256",
      );
    },
  );

  it("changes nothing else of the configuration when KANBOARD_MCP_HTTP_MAX_IN_FLIGHT is set", () => {
    const { KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: set, ...rest } = loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: "8" });
    const { KANBOARD_MCP_HTTP_MAX_IN_FLIGHT: unset, ...base } = loadHttpEnv(BASE);
    expect([set, unset]).toEqual([8, 32]);
    expect(rest).toEqual(base);
  });

  it.each([
    ["8", 8],
    ["9", 9],
    ["64", 64],
    ["512", 512],
    ["4096", 4096],
  ])("reads KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB=%j as %d", (value, expected) => {
    expect(
      loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: value }).KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB,
    ).toBe(expected);
  });

  it.each(["0", "7", "4097", "100000000000000000000", "-8", "64.5", "abc", "64x", " ", " 64", "+64", "1e2", "0x40", "true", "064", "08", "64MB"])(
    "rejects KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB=%j and names the variable, its range and its default",
    (value) => {
      const err = configError(() => loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: value }));
      expect(err.message).toBe(
        "Environment configuration is invalid:\n" +
          "  • KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB must be an integer " +
          "between 8 and 4096 (MiB of Kanboard answers all requests in flight may hold together; default 24)",
      );
    },
  );

  it("changes nothing else of the configuration when KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB is set", () => {
    const { KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: set, ...rest } = loadHttpEnv({
      ...BASE,
      KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: "16",
    });
    const { KANBOARD_MCP_HTTP_UPSTREAM_BUDGET_MB: unset, ...base } = loadHttpEnv(BASE);
    expect([set, unset]).toEqual([16, 24]);
    expect(rest).toEqual(base);
  });

  it.each(["0", "65536", "-1", "80.5", "abc", "3001x", " "])("rejects the port %j", (port) => {
    const err = configError(() => loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_PORT: port }));
    expect(err.message).toContain("KANBOARD_MCP_HTTP_PORT");
  });

  it.each(["1", "65535"])("accepts the boundary port %s", (port) => {
    expect(loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_PORT: port }).KANBOARD_MCP_HTTP_PORT).toBe(
      Number(port),
    );
  });

  it.each([
    ["LOG_LEVEL", "verbose"],
    ["KANBOARD_TIMEOUT_MS", "soon"],
    ["KANBOARD_TIMEOUT_MS", "0"],
    ["KANBOARD_TIMEOUT_MS", "-5"],
    ["KANBOARD_TIMEOUT_MS", "1.5"],
  ])("rejects %s=%j", (name, value) => {
    const err = configError(() => loadHttpEnv({ ...BASE, [name]: value }));
    expect(err.message).toContain(name);
  });

  it("reads a comma-separated origin list and trims each entry", () => {
    expect(
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: "https://lotse.example.com , http://localhost:5173,",
      }).KANBOARD_MCP_HTTP_ALLOWED_ORIGINS,
    ).toEqual(["https://lotse.example.com", "http://localhost:5173"]);
  });

  it.each([
    "lotse.example.com",
    "https://lotse.example.com/",
    "https://lotse.example.com/app",
    "*",
    "ftp://lotse.example.com",
  ])("rejects the origin %j, which is not scheme://host[:port]", (origin) => {
    const err = configError(() =>
      loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_ALLOWED_ORIGINS: origin }),
    );
    expect(err.message).toContain("KANBOARD_MCP_HTTP_ALLOWED_ORIGINS");
  });

  it.each(["KANBOARD_MCP_HTTP_ALLOW_APP_MODE", "KANBOARD_MCP_READ_ONLY"])(
    "%s is true only for exactly \"true\"",
    (name) => {
      expect(loadHttpEnv({ ...BASE, [name]: "true" })[name as "KANBOARD_MCP_READ_ONLY"]).toBe(true);
      expect(loadHttpEnv({ ...BASE, [name]: "false" })[name as "KANBOARD_MCP_READ_ONLY"]).toBe(
        false,
      );
    },
  );

  it.each([
    ["KANBOARD_MCP_HTTP_ALLOW_APP_MODE", "TRUE"],
    ["KANBOARD_MCP_HTTP_ALLOW_APP_MODE", "1"],
    ["KANBOARD_MCP_READ_ONLY", "yes"],
    ["KANBOARD_MCP_READ_ONLY", "True"],
  ])("rejects %s=%j instead of guessing", (name, value) => {
    const err = configError(() => loadHttpEnv({ ...BASE, [name]: value }));
    expect(err.message).toContain(`${name} must be "true" or "false"`);
  });

  it("lists every failing variable in one message", () => {
    const err = configError(() =>
      loadHttpEnv({ KANBOARD_MCP_HTTP_PORT: "x", LOG_LEVEL: "loud" }),
    );

    expect(err.message).toContain("KANBOARD_URL");
    expect(err.message).toContain("KANBOARD_MCP_HTTP_PORT");
    expect(err.message).toContain("LOG_LEVEL");
  });
});

describe("loadHttpEnv: delegation (mode 3, S27, S35)", () => {
  const ON: NodeJS.ProcessEnv = {
    ...BASE,
    KANBOARD_MCP_HTTP_DELEGATION: "true",
    KANBOARD_MCP_HTTP_DELEGATE_USERS: "lotse-svc",
  };

  it("is off by default, with no delegate users and a cache of 60 seconds", () => {
    expect(loadHttpEnv(BASE)).toMatchObject({
      KANBOARD_MCP_HTTP_DELEGATION: false,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: [],
      KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: 60,
    });
  });

  it("reads the flag, and the user list as exact names: trimmed, case kept, empty entries dropped", () => {
    expect(
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_DELEGATION: "true",
        KANBOARD_MCP_HTTP_DELEGATE_USERS: " lotse-svc , Lotse-Svc,, other.bot ,",
      }),
    ).toMatchObject({
      KANBOARD_MCP_HTTP_DELEGATION: true,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: ["lotse-svc", "Lotse-Svc", "other.bot"],
    });
  });

  it.each(["TRUE", "1", "yes", "on", " true"])("rejects KANBOARD_MCP_HTTP_DELEGATION=%j instead of guessing", (value) => {
    const err = configError(() => loadHttpEnv({ ...ON, KANBOARD_MCP_HTTP_DELEGATION: value }));
    expect(err.message).toContain('KANBOARD_MCP_HTTP_DELEGATION must be "true" or "false"');
  });

  it("treats the three variables as unset when they are empty", () => {
    expect(
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_DELEGATION: "",
        KANBOARD_MCP_HTTP_DELEGATE_USERS: "",
        KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: "",
      }),
    ).toEqual(loadHttpEnv(BASE));
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["only separators and spaces", " , ,"],
  ])("fails the start when delegation is on and the user list is %s", (_name, users) => {
    const err = configError(() =>
      loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_DELEGATION: "true", KANBOARD_MCP_HTTP_DELEGATE_USERS: users }),
    );
    expect(err.message).toContain("KANBOARD_MCP_HTTP_DELEGATE_USERS");
    expect(err.message).toContain("KANBOARD_MCP_HTTP_DELEGATION");
  });

  it.each([
    ["delegation on", "true"],
    ["delegation off", "false"],
    ["delegation unset", undefined],
  ])("fails the start when the list contains the application API user jsonrpc (%s)", (_name, flag) => {
    const err = configError(() =>
      loadHttpEnv({
        ...BASE,
        KANBOARD_MCP_HTTP_DELEGATION: flag,
        KANBOARD_MCP_HTTP_DELEGATE_USERS: "lotse-svc, jsonrpc",
      }),
    );
    expect(err.message).toContain("KANBOARD_MCP_HTTP_DELEGATE_USERS");
    expect(err.message).toContain("jsonrpc");
  });

  it("keeps a list that is set while delegation is off (the start warns about it)", () => {
    expect(
      loadHttpEnv({ ...BASE, KANBOARD_MCP_HTTP_DELEGATE_USERS: "lotse-svc" }),
    ).toMatchObject({ KANBOARD_MCP_HTTP_DELEGATION: false, KANBOARD_MCP_HTTP_DELEGATE_USERS: ["lotse-svc"] });
  });

  it.each([
    ["0", 0],
    ["1", 1],
    ["30", 30],
    ["60", 60],
  ])("reads KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS=%j as %d", (value, expected) => {
    expect(
      loadHttpEnv({ ...ON, KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: value })
        .KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS,
    ).toBe(expected);
  });

  it.each(["61", "600", "-1", "1.5", "abc", "60s", " ", "+5", "1e1", "0x10"])(
    "rejects KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS=%j: it can only be lowered",
    (value) => {
      const err = configError(() => loadHttpEnv({ ...ON, KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS: value }));
      expect(err.message).toContain("KANBOARD_MCP_HTTP_DELEGATION_CACHE_SECONDS");
    },
  );

  it("changes nothing else of the configuration", () => {
    const { KANBOARD_MCP_HTTP_DELEGATION: _on, KANBOARD_MCP_HTTP_DELEGATE_USERS: _users, ...rest } = loadHttpEnv(ON);
    const {
      KANBOARD_MCP_HTTP_DELEGATION: _off,
      KANBOARD_MCP_HTTP_DELEGATE_USERS: _none,
      ...base
    } = loadHttpEnv(BASE);
    expect(rest).toEqual(base);
  });
});

describe("readEnvFlag", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["false", false],
    ["true", true],
  ])("reads %j as %s", (value, expected) => {
    expect(readEnvFlag({ KANBOARD_MCP_READ_ONLY: value }, "KANBOARD_MCP_READ_ONLY")).toBe(expected);
  });

  it("throws a ConfigError naming the variable for any other value", () => {
    const err = configError(() =>
      readEnvFlag({ KANBOARD_MCP_READ_ONLY: "on" }, "KANBOARD_MCP_READ_ONLY"),
    );
    expect(err.message).toContain('KANBOARD_MCP_READ_ONLY must be "true" or "false"');
  });
});
