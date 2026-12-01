import type {
  TGetContext,
  TGetDerive,
  TGetStoreReducer,
  TRestoreAction,
  TRestoreContext,
  TSanitizeContext,
} from "../../shared/types.ts";
import { createApiClient, type ApiClient } from "./api.ts";
import { createDispatcher, type Dispatcher } from "./dispatcher.ts";
import { init } from "./init.ts";
import { createSender } from "./sender.ts";
import type {
  SanitizedAction,
  SanitizedContext,
  Storage,
  StoredError,
  TDebugState,
} from "./storage.ts";
import { createStore, type Lock, type Store } from "./store.ts";
import { createSyncer, type Syncer } from "./syncer.ts";

/** The first snapshot the core emits after a successful startup. */
export interface EngineReadySnapshot<Context> {
  /** Restored context, ready for the app/reducer. */
  context: Context;
  /** Sanitized context, suitable for sending across a transport (worker). */
  sanitizedContext: SanitizedContext;
  content: Uint8Array;
  /** Always present: the derived for the committed and live content. */
  derived: Uint8Array;
  debugState: TDebugState;
}

export interface ClientEngineParams<Action, Context> {
  /** Injected storage: browser storage in the browser, anything else elsewhere. */
  storage: Storage;
  /** Injected lock used for storage transactions and boot context writes. */
  lock: Lock;
  /** Network-availability check (browser: `the host online check`). */
  isOnline: () => boolean;
  syncPath: (clientId: string) => string;
  dispatchPath: (clientId: string) => string;
  /**
   * Extra headers sent with every HTTP request to the API (both the sync
   * stream and action dispatches) — auth tokens, custom content types, etc.
   */
  headers?: HeadersInit;
  /**
   * `credentials` mode for every HTTP request. Defaults differ per request
   * (see `createApiClient`); set it to force the same mode on both.
   */
  credentials?: RequestCredentials;
  getContext: TGetContext<Context>;
  getContextTimeoutMs: number;
  getReducer: TGetStoreReducer<Action, Context>;
  getDerive: TGetDerive;
  maxStoredErrors: number;
  restoreAction: TRestoreAction<Action>;
  sanitizeContext: TSanitizeContext<Context>;
  restoreContext: TRestoreContext<Context>;
  sendLockName: string;
  opfsLockName: string;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;

  /**
   * Called once startup succeeds, with the initial content + derived (and the
   * restored/sanitized context and initial debug state).
   */
  onReady: (snapshot: EngineReadySnapshot<Context>) => void;
  /**
   * Called with every later state + derived change (optimistic dispatches,
   * patches, refreshes). Derived is always present in this core path; the
   * browser wrapper decides whether to forward it to the main thread.
   */
  onState?: (content: Uint8Array, derived: Uint8Array, dispatchedId?: number) => void;
  /** Called with the initial debug state and on every debug-state change. */
  onDebugState?: (debugState: TDebugState) => void;
  /** Called when the API reports an expired session (401). */
  onSessionExpired?: () => void;
  /**
   * Called when startup fails and the client will never become ready (no
   * context, or `init` threw).
   */
  onInitFailed?: (error: unknown) => void;
  /**
   * Called after a local dispatch commits, so the host can wake other tabs
   * (the browser uses a cross-tab channel). Transport-specific.
   */
  onDispatched?: () => void;
}

/**
 * The environment-agnostic engine core. It orchestrates
 * `init -> createStore -> sender -> syncer -> dispatcher` using the injected
 * `Storage`/`Lock` and an injected online check, and reports lifecycle events
 * through callbacks. It owns no browser API: no DOM, no filesystem handles, no
 * global browser APIs, no worker messaging, no cross-tab channel and no
 * navigation APIs.
 *
 * The browser worker engine (`createWorkerEngine`) and an in-process client are
 * thin hosts around this core.
 */
export interface ClientEngine {
  start(): void;
  stop(): void;
  /** Dispatch an already-sanitized action. Resolves with the dispatcher result. */
  dispatch(action: SanitizedAction, dispatchId?: number): Promise<boolean>;
  clearError(id: string): Promise<void>;
  clearAllErrors(): Promise<void>;
  /** Refresh the store (does not reload a page; the host decides what that means). */
  refresh(): Promise<void>;
  /** Force-refresh the store (does not reload a page). */
  forceRefresh(): Promise<void>;
  /**
   * Abort the current sync stream, drop the in-memory committed content (and
   * the persisted state file) while keeping the outbox, then open a fresh sync
   * connection. The new connection sends an empty signature, so the server
   * answers with a full InitialPatch — this is the in-process equivalent of the
   * browser's page reload and is how the Node client makes `refresh()` really
   * refetch instead of staying on its stale signature.
   *
   * A no-op before the engine started, after `stop()`, or after the session
   * expired. Waits for the old sync loop to end before resetting the store, so
   * an in-flight patch cannot land on the fresh connection.
   */
  restart(): Promise<void>;
  forceRecomputeDerived(): Promise<void>;
  /** Re-read storage after another tab's dispatch (BrowserClient only). */
  refreshFromPeers(): Promise<void>;
}

export function createClientEngine<Action, Context>({
  storage,
  lock,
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
  sendLockName,
  opfsLockName,
  reconnectBaseDelay,
  reconnectMaxDelay,
  onReady,
  onState,
  onDebugState,
  onSessionExpired,
  onInitFailed,
  onDispatched,
}: ClientEngineParams<Action, Context>): ClientEngine {
  let syncController = new AbortController();

  let store: Store | null = null;
  let apiClient: ApiClient | null = null;
  let clientId: string | null = null;
  let syncer: Syncer | null = null;
  let dispatcher: Dispatcher | null = null;
  let debugState: TDebugState = { outboxCount: 0, errors: [] };
  let sessionExpired = false;
  let started = false;
  let stopped = false;

  return {
    start,
    stop,
    dispatch,
    clearError,
    clearAllErrors,
    refresh,
    forceRefresh,
    restart,
    forceRecomputeDerived,
    refreshFromPeers,
  };

  function start(): void {
    if (started || stopped) return;
    started = true;
    main().catch((err) => {
      console.error(err);
      void handleError(null, "Startup", err);
      onInitFailed?.(err);
    });
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    syncController.abort();
  }

  async function restart(): Promise<void> {
    if (!started || stopped || sessionExpired || store === null) return;
    const currentController = syncController;
    currentController.abort();
    // Wait for the old sync loop to finish its in-flight patch (if any) before
    // resetting the store: otherwise a patch from the connection being torn
    // down could apply after the reset and re-install stale content.
    await syncer?.done;
    if (stopped || sessionExpired) return;
    await store.resetServerState();
    if (stopped || sessionExpired) return;
    syncController = new AbortController();
    startLoops();
  }

  async function dispatch(action: SanitizedAction, dispatchId?: number): Promise<boolean> {
    if (dispatcher === null) return false;
    return dispatcher.dispatch(action, dispatchId);
  }

  async function clearError(id: string): Promise<void> {
    if (store === null) return;
    updateDebugState(await store.clearError(id));
  }

  async function clearAllErrors(): Promise<void> {
    if (store === null) return;
    updateDebugState(await store.clearAllErrors());
  }

  async function refresh(): Promise<void> {
    if (store === null) return;
    updateDebugState(await store.refresh());
  }

  async function forceRefresh(): Promise<void> {
    if (store === null) return;
    updateDebugState(await store.forceRefresh());
  }

  async function forceRecomputeDerived(): Promise<void> {
    if (store === null) return;
    await store.forceRecomputeDerived();
  }

  async function refreshFromPeers(): Promise<void> {
    if (dispatcher === null) return;
    await dispatcher.refresh();
  }

  function handleSessionExpired(): void {
    if (sessionExpired) return;
    sessionExpired = true;
    syncController.abort();
    onSessionExpired?.();
  }

  /**
   * (Re)create the sender, syncer and dispatcher around the current store and
   * controller. `clientId`/`apiClient`/`store` must already be initialized.
   */
  function startLoops(): void {
    if (store === null || apiClient === null || clientId === null) return;
    const localStore = store;
    const signal = syncController.signal;

    const sender = createSender({
      apiClient,
      clientId,
      store: localStore,
      signal,
      sendLockName,
      lock,
      onExhausted: (action) => {
        void handleError(
          localStore,
          "Send",
          `Failed to send action after retries (ts: ${action.ts})`,
          action.ts,
        );
      },
      onUnauthorized: handleSessionExpired,
    });

    syncer = createSyncer({
      signal,
      clientId,
      store: localStore,
      apiClient,
      onPatchError: (version, error) => {
        void handleError(localStore, "Sync", error, version);
      },
    });

    dispatcher = createDispatcher({
      store: localStore,
      sender,
      signal,
      onDispatchError: (error: unknown) => {
        void handleError(localStore, "Dispatch", error);
      },
      onDispatched: () => {
        onDispatched?.();
      },
    });
  }

  function updateDebugState(state: TDebugState): void {
    debugState = state;
    onDebugState?.(debugState);
  }

  async function handleError(
    targetStore: Store | null,
    kind: StoredError["kind"],
    error: unknown,
    dedupKey?: string,
  ): Promise<void> {
    const message =
      error instanceof Error ? error.message.split("\n")[0] : String(error).split("\n")[0];
    const stack = error instanceof Error ? (error.stack ?? String(error)) : String(error);
    try {
      if (targetStore) {
        const state = await targetStore.addError(kind, message, stack, dedupKey ?? message);
        updateDebugState(state);
      }
    } catch (err) {
      console.error("[handleError] Failed to store error:", err);
    }
  }

  async function main(): Promise<void> {
    const initState = await init<Action, Context>({
      getReducer,
      getDerive,
      onNoContextError: () => {
        void handleError(null, "Startup", "No context available");
      },
      onUnauthorized: handleSessionExpired,
      getContext,
      sanitizeContext,
      storage,
      lock,
      isOnline,
      getContextTimeoutMs,
      opfsLockName,
    });
    if (!initState) {
      // Init aborted before producing a Ready. Two ways here:
      // - Unauthorized context: handleSessionExpired already aborted the
      //   controller and called onSessionExpired.
      // - No context available: nothing was emitted yet.
      // Either way the client will never be ready, so report a startup failure
      // instead of letting ready() hang forever.
      if (!syncController.signal.aborted) {
        onInitFailed?.(new Error("No context available"));
      }
      return;
    }
    if (syncController.signal.aborted) {
      return;
    }

    const {
      reducer,
      derive: loadedDerive,
      state,
      context: sanitizedContext,
      clientId: loadedClientId,
      outbox,
      errors,
      serverVersion,
      derived: initialDerived,
    } = initState;

    clientId = loadedClientId;
    const context = restoreContext(sanitizedContext._context);

    // Initialize debug state from the loaded storage bookkeeping
    debugState = { outboxCount: outbox.length, errors };

    apiClient = createApiClient({
      syncPath,
      dispatchPath,
      headers,
      credentials,
      reconnectBaseDelay,
      reconnectMaxDelay,
      onUnauthorized: handleSessionExpired,
    });

    store = createStore<Action, Context>({
      context,
      storage,
      opfsLockName,
      lock,
      maxStoredErrors,
      initialState: state,
      initialOutbox: outbox,
      initialServerVersion: serverVersion,
      initialDerived,
      restoreAction,
      derive: loadedDerive,
      onState: (content: Uint8Array, derivedContent: Uint8Array, dispatchedId?: number) => {
        // Derived always rides with the state in the core; the host decides
        // whether to forward it (the browser's emitDerived escape hatch).
        onState?.(content, derivedContent, dispatchedId);
      },
      onStateChange: (outboxCount: number) => {
        debugState = { ...debugState, outboxCount };
        onDebugState?.(debugState);
      },
      reducer,
    });
    const localStore = store;

    startLoops();

    const readyDerived = localStore.getDerived();
    const readyContent = localStore.getState();

    // Ready carries the initial content + derived, so the host's derived is
    // non-null from the very first snapshot.
    onReady({
      context,
      sanitizedContext,
      content: readyContent,
      derived: readyDerived,
      debugState,
    });

    // Initial debug state, after Ready.
    onDebugState?.(debugState);
  }
}
