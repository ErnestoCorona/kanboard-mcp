/**
 * Errors of delegated mode (HTTP "on behalf of", spec S26-S47).
 *
 * Each one is a tool result with a FIXED text: a stable code, a colon and a
 * sentence written here. No Kanboard message and no method name ever reaches
 * it, so two different causes that must look alike (spec S32) produce the same
 * bytes.
 *
 * They are `KanboardApiError`s, so `toToolErrorResult` renders them through
 * their own `toMcpToolResult`. They are deliberately NOT `NotFoundError`s or
 * `AuthError`s: code that rewrites those (the project context resolver turns a
 * `NotFoundError` into a longer text, for example) leaves these alone.
 */

import { KanboardApiError, type McpToolResultError, type ToolErrorCode } from "../shared/errors.js";

/** Why a delegated call was refused; for logs and tests, never shown to the caller. */
export type DelegationFailure =
  | "operation_denied"
  | "no_visible_project"
  | "service_account_refused"
  | "on_behalf_of_itself"
  | "task_not_found"
  | "project_not_found"
  | "me_not_available"
  | "result_changed";

/** A refusal or failure of delegated mode, rendered as `<CODE>: <text>`. */
export class DelegationError extends KanboardApiError {
  public override readonly name: string = "DelegationError";
  public readonly toolCode: ToolErrorCode;
  public readonly failure: DelegationFailure;

  public constructor(failure: DelegationFailure, toolCode: ToolErrorCode, text: string) {
    super("delegation", text);
    this.failure = failure;
    this.toolCode = toolCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  public static override is(err: unknown): err is DelegationError {
    return err instanceof DelegationError;
  }

  public override toMcpToolResult(): McpToolResultError {
    return { isError: true, content: [{ type: "text", text: `${this.toolCode}: ${this.message}` }] };
  }
}

/** Text of the result for a handler method that is not open in delegated mode. */
export const OPERATION_DENIED_MESSAGE = "this operation is not available in delegated mode.";

/**
 * Text of the result when the person shares no project with the service
 * account. The same for an id Kanboard does not know and for a person without
 * a common project: the server cannot tell them apart, and must not.
 */
export const NO_VISIBLE_PROJECT_MESSAGE =
  "the delegated user has no access to any project available to this server.";

/** Text of the result when the account of the request may not delegate after all. */
export const SERVICE_ACCOUNT_REFUSED_MESSAGE =
  "this account is not accepted for delegated requests: it must be an active Kanboard user with the " +
  'application role "User" (app-user), listed in KANBOARD_MCP_HTTP_DELEGATE_USERS.';

/**
 * Text of the result when the id of the request is the service account's own.
 * Its projects ∩ its projects would be everything it sees: exactly the view a
 * delegate account must never get through this server.
 */
export const SELF_DELEGATION_MESSAGE = "a service account cannot send requests on behalf of itself.";

/** Text of the result for a project that is not visible, whatever the reason. */
export const PROJECT_NOT_FOUND_MESSAGE = "Project not found.";

/** Text of the result for a `me` in a delegated search (spec S46). */
export const ME_NOT_AVAILABLE_MESSAGE =
  '"me" is not available in a delegated search; use assigned_to_me: true or assignee:<username>.';

/** Text of the result when what was read no longer holds at the check after it. */
export const RESULT_CHANGED_MESSAGE = "Kanboard's data changed while this result was read; repeat the call.";

/** Text of the result for a task that is not visible, whatever the reason. */
export function taskNotFoundMessage(taskId: number): string {
  return `Task ${String(taskId)} not found.`;
}

/** A handler method outside the allow-list was called. */
export function operationDenied(): DelegationError {
  return new DelegationError("operation_denied", "FORBIDDEN", OPERATION_DENIED_MESSAGE);
}

/** The person and the service account have no project in common. */
export function noVisibleProject(): DelegationError {
  return new DelegationError("no_visible_project", "FORBIDDEN", NO_VISIBLE_PROJECT_MESSAGE);
}

/** Kanboard's own answer says the account may not delegate. */
export function serviceAccountRefused(): DelegationError {
  return new DelegationError("service_account_refused", "FORBIDDEN", SERVICE_ACCOUNT_REFUSED_MESSAGE);
}

/** The request names the service account itself as the person. */
export function selfDelegation(): DelegationError {
  return new DelegationError("on_behalf_of_itself", "FORBIDDEN", SELF_DELEGATION_MESSAGE);
}

/**
 * The task does not exist, is in a project the person is not in, or is in a
 * project the service account is not in: one result for the three.
 */
export function taskNotFound(taskId: number): DelegationError {
  return new DelegationError("task_not_found", "NOT_FOUND", taskNotFoundMessage(taskId));
}

/** The project does not exist or is not visible: one result for both. */
export function projectNotFound(): DelegationError {
  return new DelegationError("project_not_found", "NOT_FOUND", PROJECT_NOT_FOUND_MESSAGE);
}

/** A search query uses `me`, which Kanboard would resolve to the service account. */
export function meNotAvailable(): DelegationError {
  return new DelegationError("me_not_available", "VALIDATION_ERROR", ME_NOT_AVAILABLE_MESSAGE);
}

/** Kanboard refused a part of a result that spans several tasks or projects. */
export function resultChanged(): DelegationError {
  return new DelegationError("result_changed", "UPSTREAM_ERROR", RESULT_CHANGED_MESSAGE);
}
