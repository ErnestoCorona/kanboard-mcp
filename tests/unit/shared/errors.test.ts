import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  KanboardApiError,
  AuthError,
  NotFoundError,
  ValidationError,
  ConfigError,
  ProjectContextError,
  TimeoutError,
  EntityUnavailableError,
  ProjectUnavailableError,
  ResponseSchemaError,
  PROJECT_UNAVAILABLE_MESSAGE,
  toToolErrorResult,
} from "../../../src/shared/errors.js";

function textOf(result: { content: { text: string }[] }): string | undefined {
  return result.content[0]?.text;
}

// ---------------------------------------------------------------------------
// KanboardApiError (base)
// ---------------------------------------------------------------------------

describe("KanboardApiError", () => {
  it("sets name field correctly", () => {
    const err = new KanboardApiError("testMethod", "something failed");
    expect(err.name).toBe("KanboardApiError");
  });

  it("sets method and message fields", () => {
    const err = new KanboardApiError("getAllProjects", "internal error");
    expect(err.method).toBe("getAllProjects");
    expect(err.message).toBe("internal error");
  });

  it("is an instance of Error", () => {
    const err = new KanboardApiError("x", "y");
    expect(err).toBeInstanceOf(Error);
  });

  it("chains cause correctly via options", () => {
    const original = new Error("root cause");
    const err = new KanboardApiError("createTask", "wrapped", { cause: original });
    expect(err.cause).toBe(original);
  });

  it("carries optional code", () => {
    const err = new KanboardApiError("createTask", "failed", { code: -32603 });
    expect(err.code).toBe(-32603);
  });

  it("carries optional retryAfter", () => {
    const err = new KanboardApiError("getAllTasks", "rate limited", { retryAfter: 30 });
    expect(err.retryAfter).toBe(30);
  });

  it("code and retryAfter are undefined when not provided", () => {
    const err = new KanboardApiError("x", "y");
    expect(err.code).toBeUndefined();
    expect(err.retryAfter).toBeUndefined();
  });

  it("static is() returns true for KanboardApiError instance", () => {
    const err = new KanboardApiError("x", "y");
    expect(KanboardApiError.is(err)).toBe(true);
  });

  it("static is() returns true for subclass instance", () => {
    const err = new AuthError("x", "y");
    expect(KanboardApiError.is(err)).toBe(true);
  });

  it("static is() returns false for plain Error", () => {
    expect(KanboardApiError.is(new Error("plain"))).toBe(false);
  });

  it("static is() returns false for non-error values", () => {
    expect(KanboardApiError.is("string")).toBe(false);
    expect(KanboardApiError.is(null)).toBe(false);
    expect(KanboardApiError.is(42)).toBe(false);
  });

  it("toMcpToolResult() returns isError: true with the UPSTREAM_ERROR code", () => {
    const err = new KanboardApiError("getTask", "not available");
    const result = err.toMcpToolResult();
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "UPSTREAM_ERROR [getTask]: not available" }],
    });
  });

  it("toMcpToolResult() maps HTTP 404 of the endpoint to UPSTREAM_ERROR, not NOT_FOUND", () => {
    const err = new KanboardApiError("getTask", "Endpoint not found", { code: 404 });
    expect(textOf(err.toMcpToolResult())).toBe("UPSTREAM_ERROR [getTask]: Endpoint not found");
  });

  it("toMcpToolResult() maps HTTP 429 and 5xx to UPSTREAM_ERROR", () => {
    expect(textOf(new KanboardApiError("getAllTasks", "Rate limited", { code: 429 }).toMcpToolResult())).toBe(
      "UPSTREAM_ERROR [getAllTasks]: Rate limited",
    );
    expect(textOf(new KanboardApiError("getAllTasks", "HTTP 502 error", { code: 502 }).toMcpToolResult())).toBe(
      "UPSTREAM_ERROR [getAllTasks]: HTTP 502 error",
    );
  });
});

// ---------------------------------------------------------------------------
// AuthError
// ---------------------------------------------------------------------------

describe("AuthError", () => {
  it("sets name field correctly", () => {
    const err = new AuthError("getMe", "invalid token");
    expect(err.name).toBe("AuthError");
  });

  it("is instanceof KanboardApiError", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(err).toBeInstanceOf(KanboardApiError);
  });

  it("is instanceof Error", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(err).toBeInstanceOf(Error);
  });

  it("static is() returns true for AuthError instance", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(AuthError.is(err)).toBe(true);
  });

  it("static is() returns false for sibling NotFoundError", () => {
    const err = new NotFoundError("getTask", "not found");
    expect(AuthError.is(err)).toBe(false);
  });

  it("static is() returns false for base KanboardApiError", () => {
    const err = new KanboardApiError("x", "y");
    expect(AuthError.is(err)).toBe(false);
  });

  it("toMcpToolResult() uses AUTH_FAILED when no HTTP status is carried (401 / bad credentials)", () => {
    const err = new AuthError("getMe", "wrong password");
    const result = err.toMcpToolResult();
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "AUTH_FAILED [getMe]: wrong password" }],
    });
  });

  it("toMcpToolResult() uses AUTH_FAILED for code 401", () => {
    const err = new AuthError("getTask", "HTTP 401 Unauthorized/Forbidden", { code: 401 });
    expect(textOf(err.toMcpToolResult())).toBe("AUTH_FAILED [getTask]: HTTP 401 Unauthorized/Forbidden");
  });

  it("toMcpToolResult() uses FORBIDDEN for code 403", () => {
    const err = new AuthError("getTask", "HTTP 403 Unauthorized/Forbidden", { code: 403 });
    expect(textOf(err.toMcpToolResult())).toBe("FORBIDDEN [getTask]: HTTP 403 Unauthorized/Forbidden");
  });

  it("toMcpToolResult() reports the cause when getMe() wrapped a timeout or upstream failure", () => {
    const timeout = new AuthError("getMe", "getMe() failed during initialization: timed out", {
      cause: new TimeoutError("getMe", "Request timed out after 15000ms"),
    });
    const upstream = new AuthError("getMe", "getMe() failed during initialization: HTTP 502 error", {
      cause: new KanboardApiError("getMe", "HTTP 502 error", { code: 502 }),
    });
    expect(textOf(timeout.toMcpToolResult())).toBe("TIMEOUT [getMe]: Request timed out after 15000ms");
    expect(textOf(upstream.toMcpToolResult())).toBe("UPSTREAM_ERROR [getMe]: HTTP 502 error");
  });

  it("toMcpToolResult() stays AUTH_FAILED when getMe() wrapped a non-Kanboard cause", () => {
    const err = new AuthError("getMe", "getMe() failed during initialization: bad shape", {
      cause: new Error("bad shape"),
    });
    expect(textOf(err.toMcpToolResult())).toBe(
      "AUTH_FAILED [getMe]: getMe() failed during initialization: bad shape",
    );
  });
});

// ---------------------------------------------------------------------------
// NotFoundError
// ---------------------------------------------------------------------------

describe("NotFoundError", () => {
  it("sets name field correctly", () => {
    const err = new NotFoundError("getProjectById", "project 999 not found");
    expect(err.name).toBe("NotFoundError");
  });

  it("is instanceof KanboardApiError", () => {
    const err = new NotFoundError("getTask", "task not found");
    expect(err).toBeInstanceOf(KanboardApiError);
  });

  it("static is() returns true for NotFoundError instance", () => {
    const err = new NotFoundError("getTask", "not found");
    expect(NotFoundError.is(err)).toBe(true);
  });

  it("static is() returns false for sibling AuthError", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(NotFoundError.is(err)).toBe(false);
  });

  it("static is() returns false for sibling TimeoutError", () => {
    const err = new TimeoutError("getAllTasks", "timed out");
    expect(NotFoundError.is(err)).toBe(false);
  });

  it("toMcpToolResult() uses the NOT_FOUND code", () => {
    const err = new NotFoundError("getProjectById", "no such project");
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: "NOT_FOUND [getProjectById]: no such project" }],
    });
  });
});

// ---------------------------------------------------------------------------
// ValidationError
// ---------------------------------------------------------------------------

describe("ValidationError", () => {
  it("sets name field correctly", () => {
    const err = new ValidationError("createTask", "title required");
    expect(err.name).toBe("ValidationError");
  });

  it("is instanceof KanboardApiError", () => {
    const err = new ValidationError("createTask", "bad input");
    expect(err).toBeInstanceOf(KanboardApiError);
  });

  it("carries details when provided", () => {
    const issues = [{ path: ["title"], message: "Required" }];
    const err = new ValidationError("createTask", "validation failed", issues);
    expect(err.details).toEqual(issues);
  });

  it("details is undefined when not provided", () => {
    const err = new ValidationError("createTask", "bad input");
    expect(err.details).toBeUndefined();
  });

  it("static is() returns true for ValidationError instance", () => {
    const err = new ValidationError("createTask", "bad input");
    expect(ValidationError.is(err)).toBe(true);
  });

  it("static is() returns false for sibling AuthError", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(ValidationError.is(err)).toBe(false);
  });

  it("toMcpToolResult() uses the VALIDATION_ERROR code", () => {
    const err = new ValidationError("createTask", "title is required");
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: "VALIDATION_ERROR [createTask]: title is required" }],
    });
  });
});

// ---------------------------------------------------------------------------
// ConfigError
// ---------------------------------------------------------------------------

describe("ConfigError", () => {
  it("sets name field correctly", () => {
    const err = new ConfigError("KANBOARD_URL is missing");
    expect(err.name).toBe("ConfigError");
  });

  it("is instanceof Error", () => {
    const err = new ConfigError("bad config");
    expect(err).toBeInstanceOf(Error);
  });

  it("is NOT instanceof KanboardApiError", () => {
    const err = new ConfigError("bad config");
    expect(err).not.toBeInstanceOf(KanboardApiError);
  });

  it("carries details when provided", () => {
    const err = new ConfigError("missing env var", "KANBOARD_URL");
    expect(err.details).toBe("KANBOARD_URL");
  });

  it("details is undefined when not provided", () => {
    const err = new ConfigError("bad config");
    expect(err.details).toBeUndefined();
  });

  it("static is() returns true for ConfigError instance", () => {
    const err = new ConfigError("bad config");
    expect(ConfigError.is(err)).toBe(true);
  });

  it("static is() returns false for KanboardApiError instance", () => {
    const err = new KanboardApiError("x", "y");
    expect(ConfigError.is(err)).toBe(false);
  });

  it("static is() returns false for plain Error", () => {
    expect(ConfigError.is(new Error("plain"))).toBe(false);
  });

  it("toMcpToolResult() returns isError: true with the CONFIG_ERROR code", () => {
    const err = new ConfigError("KANBOARD_URL is required");
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: "CONFIG_ERROR: KANBOARD_URL is required" }],
    });
  });
});

// ---------------------------------------------------------------------------
// ProjectContextError — a ConfigError about the caller's project arguments
// ---------------------------------------------------------------------------

describe("ProjectContextError", () => {
  it("is a ConfigError (callers catching ConfigError keep working)", () => {
    const err = new ProjectContextError("missing", "project_id or project_identifier is required.");
    expect(err).toBeInstanceOf(ConfigError);
    expect(ConfigError.is(err)).toBe(true);
    expect(ProjectContextError.is(err)).toBe(true);
    expect(ProjectContextError.is(new ConfigError("x"))).toBe(false);
    expect(err.name).toBe("ProjectContextError");
  });

  it("carries reason and details", () => {
    const err = new ProjectContextError("not_found", "Project ID 9 does not exist", { projectId: 9 });
    expect(err.reason).toBe("not_found");
    expect(err.details).toEqual({ projectId: 9 });
  });

  it("missing project → VALIDATION_ERROR", () => {
    const err = new ProjectContextError("missing", "project_id or project_identifier is required.");
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: "VALIDATION_ERROR: project_id or project_identifier is required." }],
    });
  });

  it("unknown project → NOT_FOUND", () => {
    const err = new ProjectContextError("not_found", "Project ID 9 does not exist");
    expect(textOf(err.toMcpToolResult())).toBe("NOT_FOUND: Project ID 9 does not exist");
  });
});

// ---------------------------------------------------------------------------
// TimeoutError
// ---------------------------------------------------------------------------

describe("TimeoutError", () => {
  it("sets name field correctly", () => {
    const err = new TimeoutError("getAllTasks", "exceeded 15000ms");
    expect(err.name).toBe("TimeoutError");
  });

  it("is instanceof KanboardApiError", () => {
    const err = new TimeoutError("getAllTasks", "timed out");
    expect(err).toBeInstanceOf(KanboardApiError);
  });

  it("static is() returns true for TimeoutError instance", () => {
    const err = new TimeoutError("getAllTasks", "timed out");
    expect(TimeoutError.is(err)).toBe(true);
  });

  it("static is() returns false for sibling NotFoundError", () => {
    const err = new NotFoundError("getTask", "not found");
    expect(TimeoutError.is(err)).toBe(false);
  });

  it("static is() returns false for sibling AuthError", () => {
    const err = new AuthError("getMe", "bad creds");
    expect(TimeoutError.is(err)).toBe(false);
  });

  it("static is() returns false for sibling ValidationError", () => {
    const err = new ValidationError("createTask", "bad input");
    expect(TimeoutError.is(err)).toBe(false);
  });

  it("chains cause correctly", () => {
    const abortErr = new Error("AbortError");
    const err = new TimeoutError("getAllTasks", "timed out", { cause: abortErr });
    expect(err.cause).toBe(abortErr);
  });

  it("toMcpToolResult() uses the TIMEOUT code", () => {
    const err = new TimeoutError("getAllTasks", "exceeded 15000ms");
    expect(err.toMcpToolResult()).toEqual({
      isError: true,
      content: [{ type: "text", text: "TIMEOUT [getAllTasks]: exceeded 15000ms" }],
    });
  });
});

// ---------------------------------------------------------------------------
// Cross-class is() predicates — siblings return false
// ---------------------------------------------------------------------------

describe("static is() cross-class isolation", () => {
  it("AuthError.is() is false for NotFoundError", () => {
    expect(AuthError.is(new NotFoundError("x", "y"))).toBe(false);
  });

  it("NotFoundError.is() is false for ValidationError", () => {
    expect(NotFoundError.is(new ValidationError("x", "y"))).toBe(false);
  });

  it("ValidationError.is() is false for TimeoutError", () => {
    expect(ValidationError.is(new TimeoutError("x", "y"))).toBe(false);
  });

  it("TimeoutError.is() is false for AuthError", () => {
    expect(TimeoutError.is(new AuthError("x", "y"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// toMcpToolResult() shape contract
// ---------------------------------------------------------------------------

describe("toMcpToolResult() shape contract", () => {
  it("always returns isError: true", () => {
    const errors = [
      new KanboardApiError("a", "b"),
      new AuthError("a", "b"),
      new NotFoundError("a", "b"),
      new ValidationError("a", "b"),
      new TimeoutError("a", "b"),
      new ConfigError("b"),
    ];
    for (const err of errors) {
      expect(err.toMcpToolResult().isError).toBe(true);
    }
  });

  it("always returns content array with exactly one text item", () => {
    const errors = [
      new KanboardApiError("a", "b"),
      new AuthError("a", "b"),
      new NotFoundError("a", "b"),
      new ValidationError("a", "b"),
      new TimeoutError("a", "b"),
      new ConfigError("b"),
      new ProjectContextError("missing", "b"),
    ];
    for (const err of errors) {
      const { content } = err.toMcpToolResult();
      expect(content).toHaveLength(1);
      expect(content[0]?.type).toBe("text");
      expect(typeof content[0]?.text).toBe("string");
    }
  });
});

// ---------------------------------------------------------------------------
// toToolErrorResult — any thrown value → coded MCP error result (S22)
// ---------------------------------------------------------------------------

describe("toToolErrorResult()", () => {
  it("uses the error's own toMcpToolResult() for Kanboard and config errors", () => {
    const cases: [unknown, string][] = [
      [new AuthError("getMe", "bad creds"), "AUTH_FAILED [getMe]: bad creds"],
      [new AuthError("getTask", "denied", { code: 403 }), "FORBIDDEN [getTask]: denied"],
      [new NotFoundError("getTask", "gone"), "NOT_FOUND [getTask]: gone"],
      [new ValidationError("createTask", "bad"), "VALIDATION_ERROR [createTask]: bad"],
      [new KanboardApiError("getTask", "Internal error", { code: -32603 }), "UPSTREAM_ERROR [getTask]: Internal error"],
      [new TimeoutError("getTask", "slow"), "TIMEOUT [getTask]: slow"],
      [new ConfigError("KANBOARD_URL is required"), "CONFIG_ERROR: KANBOARD_URL is required"],
      [new ProjectContextError("missing", "need a project"), "VALIDATION_ERROR: need a project"],
    ];
    for (const [err, text] of cases) {
      expect(toToolErrorResult(err)).toEqual({ isError: true, content: [{ type: "text", text }] });
    }
  });

  it("maps a ZodError to VALIDATION_ERROR listing each issue with its path", () => {
    const parsed = z
      .object({ project_id: z.number(), title: z.string() })
      .strict()
      .safeParse({ project_id: "x", extra: 1 });

    expect(textOf(toToolErrorResult(parsed.error))).toBe(
      "VALIDATION_ERROR: project_id: Expected number, received string; title: Required; " +
        "Unrecognized key(s) in object: 'extra'",
    );
  });

  it("maps an unknown error to a generic INTERNAL_ERROR without message, stack or secrets", () => {
    const err = new Error("token=s3cr3t");
    const result = toToolErrorResult(err);
    expect(result).toEqual({
      isError: true,
      content: [{ type: "text", text: "INTERNAL_ERROR: An unexpected error occurred." }],
    });
    expect(JSON.stringify(result)).not.toContain("s3cr3t");
  });

  it("maps thrown non-Error values to INTERNAL_ERROR", () => {
    for (const value of ["oops", 42, null, undefined, { message: "x" }]) {
      expect(textOf(toToolErrorResult(value))).toBe("INTERNAL_ERROR: An unexpected error occurred.");
    }
  });

  it("calls onUnexpected only for errors that become INTERNAL_ERROR", () => {
    const onUnexpected = vi.fn();
    const unknownErr = new TypeError("x is not a function");

    toToolErrorResult(new NotFoundError("getTask", "gone"), onUnexpected);
    toToolErrorResult(new ConfigError("bad"), onUnexpected);
    expect(onUnexpected).not.toHaveBeenCalled();

    toToolErrorResult(unknownErr, onUnexpected);
    expect(onUnexpected).toHaveBeenCalledOnce();
    expect(onUnexpected).toHaveBeenCalledWith(unknownErr);
  });
});

// ---------------------------------------------------------------------------
// ResponseSchemaError — an answer the schema refused
// ---------------------------------------------------------------------------

describe("ResponseSchemaError", () => {
  it("is a KanboardApiError with its own name, and carries what was read of the answer", () => {
    const err = new ResponseSchemaError("getTask", "getTask: response schema mismatch — Expected string, received null", {
      id: 201,
      project_id: 2,
    });

    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ResponseSchemaError");
    expect(err.method).toBe("getTask");
    expect(err.entity).toEqual({ id: 201, project_id: 2 });
    expect(ResponseSchemaError.is(err)).toBe(true);
    expect(ResponseSchemaError.is(new KanboardApiError("getTask", "x"))).toBe(false);
    expect(NotFoundError.is(err)).toBe(false);
    expect(EntityUnavailableError.is(err)).toBe(false);
  });

  it("has no entity when nothing could be read", () => {
    expect(new ResponseSchemaError("getTask", "x").entity).toBeUndefined();
  });

  it("renders exactly like the base class: UPSTREAM_ERROR, and nothing of the entity", () => {
    const message = "getTask: response schema mismatch — Expected string, received null";
    const err = new ResponseSchemaError("getTask", message, { id: 201, project_id: 2 });

    expect(textOf(err.toMcpToolResult())).toBe(textOf(new KanboardApiError("getTask", message).toMcpToolResult()));
    expect(textOf(toToolErrorResult(err))).toBe(`UPSTREAM_ERROR [getTask]: ${message}`);
  });
});

// ---------------------------------------------------------------------------
// ProjectUnavailableError — Kanboard's `false` for a project by identifier or name
// ---------------------------------------------------------------------------

describe("ProjectUnavailableError", () => {
  it("is an EntityUnavailableError with the fixed text", () => {
    const err = new ProjectUnavailableError("getProjectByIdentifier");

    expect(err).toBeInstanceOf(EntityUnavailableError);
    expect(err).toBeInstanceOf(KanboardApiError);
    expect(err).not.toBeInstanceOf(NotFoundError);
    expect(err.name).toBe("ProjectUnavailableError");
    expect(err.method).toBe("getProjectByIdentifier");
    expect(err.message).toBe("Project not found or not accessible.");
    expect(PROJECT_UNAVAILABLE_MESSAGE).toBe("Project not found or not accessible.");
    expect(ProjectUnavailableError.is(err)).toBe(true);
    expect(EntityUnavailableError.is(err)).toBe(true);
    expect(ProjectUnavailableError.is(new EntityUnavailableError("getTask", "x"))).toBe(false);
  });

  it.each(["getProjectByIdentifier", "getProjectByName"])("%s: reported as NOT_FOUND", (method) => {
    expect(textOf(toToolErrorResult(new ProjectUnavailableError(method)))).toBe(
      `NOT_FOUND [${method}]: Project not found or not accessible.`,
    );
  });

  it("leaves the plain EntityUnavailableError an upstream error", () => {
    expect(textOf(toToolErrorResult(new EntityUnavailableError("getTask", "getTask: said no")))).toBe(
      "UPSTREAM_ERROR [getTask]: getTask: said no",
    );
  });
});
