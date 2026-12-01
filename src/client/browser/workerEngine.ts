import type {
  TGetContext,
  TGetDerive,
  TGetStoreReducer,
  TRestoreAction,
  TRestoreContext,
  TSanitizeContext,
} from "../../shared/types.ts";
import { checkCapabilities } from "./capabilities.ts";
import { createClientEngine } from "../common/engine.ts";
import { withLock } from "./lock.ts";
import { createStorage } from "./opfsStorage.ts";
import type { TWorkerInMessage, TWorkerOutMessage } from "./messages.ts";

export interface TWorkerEngine {
  /**
   * Feed a main→worker message into the engine. The host wires this to the
   * worker global's `message` event (e.g. `self.addEventListener("message",
   * (e) => engine.receive(e.data))`) — the engine owns no listener itself, so
   * your own protocol can share the same worker. Messages without a `kind`
   * string are ignored.
   */
  receive(message: TWorkerInMessage): void;
  start(): void;
}

export interface TWorkerEngineParams<Action, Context> {
  /**
   * Post a worker→main message. The host wires this to `self.postMessage` and
   * MUST forward `transfer`: the engine computes the transfer list (always a
   * real array, empty when nothing is transferable) so the `Ready`/`State`
   * state buffers are transferred — not cloned — to the main thread. The
   * parameter is non-optional precisely so this forward can't be dropped by
   * accident (e.g. `emit: (message, transfer) => self.postMessage(message,
   * transfer)`).
   */
  emit: (message: TWorkerOutMessage, transfer: Transferable[]) => void;
  /**
   * Close the worker scope (e.g. `() => self.close()`). Called when the main
   * thread sends `Terminate`. The engine itself never touches the worker
   * global.
   */
  close: () => void;
  crossTabDispatchChannelName: string;
  stateFileName: string;
  dispatchPath: (clientId: string) => string;
  /**
   * Extra headers sent with every HTTP request to the API (both the sync
   * stream and action dispatches) — auth tokens, custom content types, etc.
   * Forwarded verbatim to `fetch`; nothing is added unless you set it.
   */
  headers?: HeadersInit;
  /**
   * `credentials` mode for every HTTP request. Defaults to the browser's
   * `same-origin` for the sync stream and `include` for dispatch; set it here
   * to force the same mode on both (e.g. `"include"` for a cross-origin API
   * that needs cookies).
   */
  credentials?: RequestCredentials;
  getContext: TGetContext<Context>;
  getContextTimeoutMs: number;
  getReducer: TGetStoreReducer<Action, Context>;
  /**
   * Recompute the derived value for the committed server content. Derived is
   * always on — `getDerive` and `derivedFileName` are required, on the client
   * and server alike, and the same `derive` must run on both sides (see README).
   */
  getDerive: TGetDerive;
  maxStoredErrors: number;
  /** OPFS file holding the engine bookkeeping (clientId, hlc, outbox, …). */
  metaFileName: string;
  /** Called in-process with every state content change (same content the
   * main thread receives), once with the initial content on startup. Only
   * valid for the duration of the call — copy it if it must be retained
   * beyond the next emission. */
  onState?: (content: Uint8Array) => void;
  /** Called in-process with every derived change (same bytes the main thread
   * receives via `subscribeDerived`), once with the initial derived on
   * startup. Only valid for the duration of the call. */
  onDerived?: (derived: Uint8Array) => void;
  opfsLockName: string;
  reconnectBaseDelay?: number;
  reconnectMaxDelay?: number;
  restoreAction: TRestoreAction<Action>;
  sanitizeContext: TSanitizeContext<Context>;
  restoreContext: TRestoreContext<Context>;
  sendLockName: string;
  syncPath: (clientId: string) => string;
  /** OPFS file holding the derived value (always configured — derived is always on). */
  derivedFileName: string;
  /**
   * Escape hatch for large derived values. Derived is always computed and the
   * in-process `onDerived` hook always fires. By default every `Ready`/
   * `State` message also carries the derived bytes to the main thread
   * (each emission costs a `slice()` copy; the transfer itself is O(1) —
   * zero-copy). Set `emitDerived: false` to skip that per-snapshot copy:
   * only the initial derived (in `Ready`) is delivered, later snapshots
   * arrive without an updated derived. The main thread's `getDerived()` is
   * never null — it just keeps the last delivered value.
   */
  emitDerived?: boolean;
}

/**
 * Browser host around the shared engine core. It supplies the browser-specific
 * pieces — OPFS storage, `navigator.locks`, `navigator.onLine`, the
 * BroadcastChannel multi-tab wake-up and the worker postMessage protocol — and
 * leaves init/store/sender/syncer/dispatcher orchestration to `engine.ts`.
 */
export function createWorkerEngine<Action, Context>({
  emit,
  close,
  crossTabDispatchChannelName,
  stateFileName,
  metaFileName,
  derivedFileName,
  emitDerived = true,
  onState,
  onDerived,
  ...coreParams
}: TWorkerEngineParams<Action, Context>): TWorkerEngine {
  let broadcastChannel: BroadcastChannel | null = null;
  let stopped = false;

  // Before startup completes, only Terminate is meaningful (matching the old
  // behavior: other messages are ignored until the engine is ready).
  let receiveMessage: (message: TWorkerInMessage) => void = preInitReceive;

  const engine = createClientEngine<Action, Context>({
    ...coreParams,
    storage: createStorage({ stateFileName, metaFileName, derivedFileName }),
    lock: withLock,
    isOnline: () => navigator.onLine,
    onReady: (snapshot) => {
      broadcastChannel = new BroadcastChannel(crossTabDispatchChannelName);
      broadcastChannel.onmessage = () => {
        void engine.refreshFromPeers();
      };
      // In-process hooks first; the message path slices before transferring,
      // so the hooks' references are never detached.
      onState?.(snapshot.content);
      onDerived?.(snapshot.derived);
      // Ready always carries the initial derived, so the main thread's
      // `getDerived()` is non-null even when `emitDerived` is false.
      sendMessage({
        kind: "Ready",
        context: snapshot.sanitizedContext,
        state: snapshot.content.slice().buffer,
        derived: snapshot.derived.slice().buffer,
      });
      receiveMessage = handleMessage;
    },
    onState: (content, derived, dispatchedId) => {
      onState?.(content);
      onDerived?.(derived);
      sendMessage({
        kind: "State",
        content: content.slice().buffer,
        ...(emitDerived ? { derived: derived.slice().buffer } : {}),
        ...(dispatchedId === undefined ? {} : { dispatchedId }),
      });
    },
    onDebugState: (debugState) => {
      sendMessage({ kind: "DebugState", ...debugState });
    },
    onSessionExpired: () => {
      sendMessage({ kind: "SessionExpired" });
    },
    onInitFailed: (error) => {
      sendInitFailed(error);
    },
    onDispatched: () => {
      broadcastChannel?.postMessage("dispatch");
    },
  });

  return {
    receive,
    start,
  };

  function start(): void {
    try {
      checkCapabilities();
    } catch (err) {
      console.error(err);
      sendInitFailed(err);
      return;
    }
    engine.start();
  }

  function sendInitFailed(err: unknown): void {
    sendMessage({
      kind: "InitFailed",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  function receive(message: TWorkerInMessage): void {
    // The host may hand this any `event.data` (even non-objects) when the app
    // shares the worker global with its own protocol, so guard loosely.
    const candidate = message as unknown;
    const kind = (candidate as { kind?: unknown } | null)?.kind;
    if (typeof kind !== "string") {
      return;
    }
    receiveMessage(message);
  }

  function preInitReceive(message: TWorkerInMessage): void {
    if (message.kind === "Terminate") {
      shutdown();
    }
  }

  function shutdown(): void {
    if (stopped) return;
    stopped = true;
    broadcastChannel?.close();
    broadcastChannel = null;
    engine.stop();
    close();
  }

  function handleMessage(message: TWorkerInMessage): void {
    if (message.kind === "Terminate") {
      shutdown();
      return;
    }
    if (message.kind === "Dispatch") {
      engine.dispatch(message.action, message.id).then(
        (ok) => {
          if (message.ack) {
            sendMessage({ kind: "Dispatched", id: message.id!, ok });
          }
        },
        () => {
          // Queue aborted (e.g. session expired while shutting down).
          if (message.ack) {
            sendMessage({ kind: "Dispatched", id: message.id!, ok: false });
          }
        },
      );
      return;
    }
    if (message.kind === "ClearError") {
      void engine.clearError(message.id);
      return;
    }
    if (message.kind === "ClearAllErrors") {
      void engine.clearAllErrors();
      return;
    }
    if (message.kind === "Refresh") {
      void engine.refresh().then(() => {
        sendMessage({ kind: "Reload" });
      });
      return;
    }
    if (message.kind === "ForceRefresh") {
      void engine.forceRefresh().then(() => {
        sendMessage({ kind: "Reload" });
      });
      return;
    }
    if (message.kind === "ForceRecomputeDerived") {
      void engine.forceRecomputeDerived();
      return;
    }
    // Unknown kinds are ignored. This keeps the protocol open: an app sharing
    // this worker handles its own `{ kind }` messages in its own event
    // listeners.
    message satisfies never;
  }

  function sendMessage(message: TWorkerOutMessage): void {
    emit(message, getTransferable(message));
  }

  function getTransferable(message: TWorkerOutMessage): Transferable[] {
    if (message.kind === "Ready") {
      return [message.state, ...(message.derived ? [message.derived] : [])];
    }
    if (message.kind === "State") {
      return [message.content, ...(message.derived ? [message.derived] : [])];
    }
    return [];
  }
}
