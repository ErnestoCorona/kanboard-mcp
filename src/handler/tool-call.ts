/**
 * The tool call that a request to Kanboard is made for.
 *
 * Handlers and resolvers do not pass a signal down, so the one of the call is kept in the
 * async context: what is awaited inside {@link inToolCall} sees it, and nothing else does.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<AbortSignal | undefined>();

/** Run a tool. `signal` is aborted when the client cancels the call or is gone. */
export function inToolCall<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  return current.run(signal, work);
}

/** The signal of the tool call this runs in, if any. */
export function toolCallSignal(): AbortSignal | undefined {
  return current.getStore();
}
