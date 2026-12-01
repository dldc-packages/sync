import type { TRestoreContext, TSanitizeAction } from "../../shared/types.ts";
import {
  createClientState,
  type PendingDispatch,
  type TClientState,
} from "../common/clientState.ts";
import type { CommonClient } from "../common/commonClient.ts";
import type { TWorkerInMessage, TWorkerOutMessage } from "./messages.ts";

/**
 * The browser client: the environment-agnostic `CommonClient` surface plus the
 * transport-specific `receive` used to feed worker messages into it.
 */
export interface BrowserClient<Action, Context> extends CommonClient<Action, Context> {
  /**
   * Feed a worker→main message into the client. The host wires this to the
   * worker's `message` event (e.g. `worker.addEventListener("message", (e) =>
   * client.receive(e.data))`) — the client owns no listener itself, so your own
   * protocol can share the same worker. Messages without a `kind` string are
   * ignored.
   */
  receive(message: TWorkerOutMessage): void;
}

export interface TBrowserClientParams<Action, Context> {
  /**
   * Post a main→worker message. The host wires this to the worker's
   * `postMessage` (e.g. `emit: (message) => worker.postMessage(message)`) — the
   * client never touches the `Worker` API itself.
   */
  emit: (message: TWorkerInMessage) => void;
  sanitizeAction: TSanitizeAction<Action>;
  restoreContext: TRestoreContext<Context>;
}

/**
 * Create the main-thread browser client. It speaks the worker postMessage
 * protocol (see `createWorkerEngine`) and exposes the shared `CommonClient`
 * semantics.
 */
export function createBrowserClient<Action, Context>({
  emit,
  sanitizeAction,
  restoreContext,
}: TBrowserClientParams<Action, Context>): BrowserClient<Action, Context> {
  const clientState: TClientState<Context> = createClientState<Context>({
    notReadyMessage: "Worker not ready",
    alreadyInitializedMessage: "Worker already initialized",
  });

  return {
    subscribeState: (callback) => clientState.subscribeState(callback),
    subscribeDerived: (callback) => clientState.subscribeDerived(callback),
    subscribeDispatched: (callback) => clientState.subscribeDispatched(callback),
    subscribeDebugState: (callback) => clientState.subscribeDebugState(callback),
    ready: () => clientState.ready(),
    getState: () => clientState.getState(),
    getStateVersion: () => clientState.getStateVersion(),
    getDerived: () => clientState.getDerived(),
    getContext: () => clientState.getContext(),
    getDebugState: () => clientState.getDebugState(),
    dispatch,
    dispatchAsync,
    clearError,
    clearAllErrors,
    refresh,
    forceRefresh,
    forceRecomputeDerived,
    stop,
    receive,
  };

  function dispatch(action: Action): void {
    sendMessage({
      kind: "Dispatch",
      action: { _action: sanitizeAction(action) },
    });
  }

  /**
   * Like `dispatch`, but returns a promise that resolves once the worker has
   * applied the action to the local (optimistic) state — i.e. the same
   * snapshot that `subscribeState` delivers.
   *
   * Ordering guarantee: when the promise resolves, the action is present in
   * `getState()` and a `subscribeState` event that includes it has
   * already been delivered. The commit snapshot itself settles the pending
   * dispatch (a transport ack can also settle it; whichever comes first wins).
   *
   * The promise rejects if the worker fails to apply the action (or shuts
   * down before applying it).
   *
   * Pass the optional `id` to correlate the dispatch with
   * `subscribeDispatched`: when the commit snapshot is about to be delivered,
   * every `subscribeDispatched` subscriber is called with that same id —
   * synchronously and with `getState()` already pointing at the commit
   * snapshot, but BEFORE the snapshot reaches state subscribers.
   */
  function dispatchAsync(action: Action, id?: number): Promise<void> {
    let sanitized: unknown;
    try {
      sanitized = sanitizeAction(action);
    } catch (error) {
      return Promise.reject(error);
    }
    let pending: PendingDispatch;
    try {
      pending = clientState.beginDispatch(id);
    } catch (error) {
      return Promise.reject(error);
    }
    try {
      sendMessage({
        kind: "Dispatch",
        id: pending.id,
        ack: true,
        action: { _action: sanitized },
      });
    } catch (error) {
      clientState.rejectDispatch(pending.id, error);
    }
    return pending.promise;
  }

  function stop(): void {
    clientState.failReady(new Error("Worker stopped"));
    clientState.failPendingDispatches(new Error("Worker stopped"));
    sendMessage({ kind: "Terminate" });
  }

  function clearError(id: string): void {
    sendMessage({ kind: "ClearError", id });
  }

  function clearAllErrors(): void {
    sendMessage({ kind: "ClearAllErrors" });
  }

  function refresh(): void {
    sendMessage({ kind: "Refresh" });
  }

  function forceRefresh(): void {
    sendMessage({ kind: "ForceRefresh" });
  }

  function forceRecomputeDerived(): void {
    sendMessage({ kind: "ForceRecomputeDerived" });
  }

  function sendMessage(message: TWorkerInMessage): void {
    emit(message);
  }

  /**
   * Feed a worker→main message into the client (see `BrowserClient.receive`).
   * Anything that is not a sync message — e.g. your own protocol sharing the
   * same worker — is ignored.
   */
  function receive(message: TWorkerOutMessage): void {
    // The host may hand this any `event.data` (even non-objects) when the app
    // shares the worker with its own protocol, so guard loosely at runtime.
    const candidate = message as unknown;
    const kind = (candidate as { kind?: unknown } | null)?.kind;
    if (typeof kind !== "string") {
      return;
    }
    handleOutMessage(message);
  }

  function handleOutMessage(message: TWorkerOutMessage) {
    if (message.kind === "Ready") {
      clientState.commitReady({
        content: new Uint8Array(message.state),
        derived: new Uint8Array(message.derived),
        context: restoreContext(message.context._context),
        debugState: { outboxCount: 0, errors: [] },
      });
      return;
    }
    if (message.kind === "State") {
      clientState.commitState({
        content: new Uint8Array(message.content),
        ...(message.derived === undefined ? {} : { derived: new Uint8Array(message.derived) }),
        ...(message.dispatchedId === undefined ? {} : { dispatchedId: message.dispatchedId }),
      });
      return;
    }
    if (message.kind === "DebugState") {
      clientState.commitDebugState({
        outboxCount: message.outboxCount,
        errors: message.errors,
      });
      return;
    }
    if (message.kind === "Dispatched") {
      clientState.settleDispatch(message.id, message.ok);
      return;
    }
    if (message.kind === "Reload") {
      globalThis.location.reload();
      return;
    }
    if (message.kind === "SessionExpired") {
      clientState.failReady(new Error("Session expired before the worker became ready"));
      clientState.failPendingDispatches(new Error("Session expired before dispatch was applied"));
      void forceServerReload();
      return;
    }
    if (message.kind === "InitFailed") {
      // The worker will never be Ready (e.g. no context, or startup threw).
      // Reject ready() so callers awaiting it don't hang forever.
      clientState.failReady(new Error(`Worker failed to initialize: ${message.error}`));
      return;
    }
    // Unknown kinds are ignored. This keeps the protocol open: an app sharing
    // this worker posts its own `{ kind }` messages through the same channel.
  }
}

/** @deprecated Use `BrowserClient` from `@dldc/sync/client/browser`. */
export type WorkerClient<Action, Context> = BrowserClient<Action, Context>;

/** @deprecated Use `TBrowserClientParams`. */
export type TWorkerClientParams<Action, Context> = TBrowserClientParams<Action, Context>;

/** @deprecated Use `createBrowserClient` from `@dldc/sync/client/browser`. */
export const createWorkerClient: typeof createBrowserClient = createBrowserClient;

let forceReloading = false;

export async function forceServerReload(): Promise<void> {
  if (forceReloading) return;
  forceReloading = true;
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ("caches" in globalThis) {
      const keys = await globalThis.caches.keys();
      await Promise.all(keys.map((k) => globalThis.caches.delete(k)));
    }
  } catch {
    // ignore — still force the navigation below
  }
  globalThis.location.replace(globalThis.location.pathname);
}
