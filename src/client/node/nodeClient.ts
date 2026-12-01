import type {
  TGetContext,
  TGetDerive,
  TGetStoreReducer,
  TRestoreAction,
  TRestoreContext,
  TSanitizeAction,
  TSanitizeContext,
} from "../../shared/types.ts";
import { createClientState, type TClientState } from "../common/clientState.ts";
import type { CommonClient } from "../common/commonClient.ts";
import { createClientEngine, type ClientEngine } from "../common/engine.ts";
import type { Storage } from "../common/storage.ts";
import { createNodeLock } from "./nodeLock.ts";
import { createNodeStorage } from "./nodeStorage.ts";

/**
 * The Node.js client: the environment-agnostic `CommonClient` surface running
 * the shared engine in-process (no worker, no `postMessage`, no browser API).
 *
 * Supported model: **one `NodeClient` per directory per process**. Storage is
 * guarded by an in-process lock; a second client on the same directory in the
 * same process (or another process) is not coordinated.
 */
export type NodeClient<Action, Context> = CommonClient<Action, Context>;

export interface TNodeClientParams<Action, Context> {
  /** Directory holding the state/meta/derived files. Created if missing. */
  directory: string;
  /** File holding the synced app data (the state content). */
  stateFileName: string;
  /** File holding the engine bookkeeping (clientId, hlc, outbox, …). */
  metaFileName: string;
  /** File holding the derived value (always configured — derived is always on). */
  derivedFileName: string;
  /** API path for the long-lived sync stream, given the persisted clientId. */
  syncPath: (clientId: string) => string;
  /** API path for action dispatches, given the persisted clientId. */
  dispatchPath: (clientId: string) => string;
  getReducer: TGetStoreReducer<Action, Context>;
  getDerive: TGetDerive;
  /** Fetch the current context (auth/user). Falls back to the saved context offline. */
  getContext: TGetContext<Context>;
  /** Abort timeout for `getContext` during startup. Defaults to 3000 ms. */
  getContextTimeoutMs?: number;
  sanitizeAction: TSanitizeAction<Action>;
  restoreAction: TRestoreAction<Action>;
  sanitizeContext: TSanitizeContext<Context>;
  restoreContext: TRestoreContext<Context>;
  /** Cap on persisted local errors. Defaults to 20. */
  maxStoredErrors?: number;
  /** Extra headers sent with every API request (sync stream + dispatches). */
  headers?: HeadersInit;
  /** `credentials` mode for every API request. */
  credentials?: RequestCredentials;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
  /**
   * Called in-process with every state content change (same content
   * `subscribeState` delivers), once with the initial content on startup.
   * Only valid for the duration of the call — copy it if it must be retained.
   */
  onState?: (content: Uint8Array) => void;
  /** Called in-process with every derived change, once with the initial one. */
  onDerived?: (derived: Uint8Array) => void;
  /**
   * Network-availability check consulted during startup. When it returns
   * false, the saved context is used instead of calling `getContext`. Defaults
   * to `() => true`.
   */
  isOnline?: () => boolean;
  /**
   * Called when the API reports an expired session (401). `ready()` and any
   * pending `dispatchAsync` are rejected and the loops stop; use this to
   * redirect to a login page or exit.
   */
  onSessionExpired?: () => void;
}

/**
 * Create an in-process Node client. It starts immediately and returns
 * synchronously, exactly like the browser client: use `ready()` to await the
 * first snapshot.
 *
 * `refresh()`/`forceRefresh()` really refetch: they abort the sync stream,
 * clear the local committed state and reconnect with an empty signature, so
 * the server answers with a full InitialPatch. Pending dispatches are rejected.
 */
export function createNodeClient<Action, Context>({
  directory,
  stateFileName,
  metaFileName,
  derivedFileName,
  syncPath,
  dispatchPath,
  getReducer,
  getDerive,
  getContext,
  getContextTimeoutMs = 3_000,
  sanitizeAction,
  restoreAction,
  sanitizeContext,
  restoreContext,
  maxStoredErrors = 20,
  headers,
  credentials,
  reconnectBaseDelay,
  reconnectMaxDelay,
  onState,
  onDerived,
  isOnline = () => true,
  onSessionExpired,
}: TNodeClientParams<Action, Context>): NodeClient<Action, Context> {
  const clientState: TClientState<Context> = createClientState<Context>({
    notReadyMessage: "Client not ready",
    alreadyInitializedMessage: "Client already initialized",
  });

  const storage: Storage = createNodeStorage({
    directory,
    stateFileName,
    metaFileName,
    derivedFileName,
  });

  let engine: ClientEngine | null = null;
  let refreshInFlight = false;

  engine = createClientEngine<Action, Context>({
    storage,
    lock: createNodeLock(),
    isOnline,
    syncPath,
    dispatchPath,
    headers,
    credentials,
    getContext,
    getContextTimeoutMs,
    getReducer,
    getDerive,
    maxStoredErrors,
    restoreAction,
    restoreContext,
    sanitizeContext,
    sendLockName: "node-send",
    opfsLockName: "node-storage",
    reconnectBaseDelay,
    reconnectMaxDelay,
    onReady: (snapshot) => {
      // In-process hooks first, then subscribers (mirrors the worker host).
      onState?.(snapshot.content);
      onDerived?.(snapshot.derived);
      clientState.commitReady({
        content: snapshot.content,
        derived: snapshot.derived,
        context: snapshot.context,
        debugState: snapshot.debugState,
      });
    },
    onState: (content, derived, dispatchedId) => {
      onState?.(content);
      onDerived?.(derived);
      clientState.commitState({
        content,
        derived,
        ...(dispatchedId === undefined ? {} : { dispatchedId }),
      });
    },
    onDebugState: (debugState) => {
      clientState.commitDebugState(debugState);
    },
    onSessionExpired: () => {
      clientState.failReady(new Error("Session expired before the client became ready"));
      clientState.failPendingDispatches(new Error("Session expired before dispatch was applied"));
      engine?.stop();
      onSessionExpired?.();
    },
    onInitFailed: (error) => {
      clientState.failReady(
        new Error(
          `Client failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    },
  });
  engine.start();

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
  };

  function dispatch(action: Action): void {
    const sanitized = { _action: sanitizeAction(action) };
    void engine?.dispatch(sanitized);
  }

  /**
   * Same guarantees as the browser client: resolves after the local commit
   * snapshot reached `subscribeState` (with `getState()` already containing the
   * action), rejects if the dispatch fails or the client stops/refreshes first.
   */
  function dispatchAsync(action: Action, id?: number): Promise<void> {
    let sanitized: unknown;
    try {
      sanitized = sanitizeAction(action);
    } catch (error) {
      return Promise.reject(error);
    }
    let pending;
    try {
      pending = clientState.beginDispatch(id);
    } catch (error) {
      return Promise.reject(error);
    }
    engine?.dispatch({ _action: sanitized }, pending.id).then(
      (ok) => {
        if (!ok) {
          clientState.rejectDispatch(pending.id, new Error("Dispatch failed to apply"));
        }
      },
      (error: unknown) => {
        clientState.rejectDispatch(pending.id, error);
      },
    );
    return pending.promise;
  }

  function clearError(id: string): void {
    void engine?.clearError(id);
  }

  function clearAllErrors(): void {
    void engine?.clearAllErrors();
  }

  function refresh(): void {
    void restart(true);
  }

  function forceRefresh(): void {
    void restart(false);
  }

  async function restart(keepOutbox: boolean): Promise<void> {
    if (refreshInFlight) return;
    refreshInFlight = true;
    clientState.failPendingDispatches(new Error("Refresh interrupted pending dispatch"));
    try {
      if (keepOutbox) {
        await engine?.refresh();
      } else {
        await engine?.forceRefresh();
      }
      await engine?.restart();
    } catch (error) {
      console.error("[node-client] refresh failed:", error);
    } finally {
      refreshInFlight = false;
    }
  }

  function forceRecomputeDerived(): void {
    void engine?.forceRecomputeDerived();
  }

  function stop(): void {
    clientState.failReady(new Error("Client stopped"));
    clientState.failPendingDispatches(new Error("Client stopped"));
    engine?.stop();
  }
}
