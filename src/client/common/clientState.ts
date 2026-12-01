import { createSubscription, type TSubscriptionCallback, type TUnsubscribe } from "@dldc/pubsub";
import { createDeferred, type TDeferred } from "../../shared/deferred.ts";
import type { TDebugState } from "./storage.ts";

/** The first snapshot, delivered when initialization succeeds. */
export interface ReadySnapshot<Context> {
  content: Uint8Array;
  derived: Uint8Array;
  context: Context;
  debugState?: TDebugState;
}

/** A later snapshot; `derived` is optional so transports can omit it. */
export interface StateSnapshot {
  content: Uint8Array;
  derived?: Uint8Array;
  /** Set when this snapshot commits the action of a `dispatchAsync` call. */
  dispatchedId?: number;
}

/** A dispatch whose promise settles when its commit snapshot is delivered. */
export interface PendingDispatch {
  id: number;
  promise: Promise<void>;
}

export interface ClientStateParams {
  /** Error message used by getters before the first snapshot. */
  notReadyMessage?: string;
  /** Error message used when a second Ready snapshot arrives. */
  alreadyInitializedMessage?: string;
}

export interface TClientState<Context> {
  subscribeState(callback: TSubscriptionCallback<Uint8Array>): TUnsubscribe;
  subscribeDerived(callback: TSubscriptionCallback<Uint8Array>): TUnsubscribe;
  subscribeDispatched(callback: TSubscriptionCallback<number>): TUnsubscribe;
  subscribeDebugState(callback: TSubscriptionCallback<TDebugState>): TUnsubscribe;

  ready(): Promise<void>;
  /** True once the first snapshot was delivered and no failure was recorded. */
  isReady(): boolean;
  getState(): Uint8Array;
  getStateVersion(): number;
  getDerived(): Uint8Array;
  getContext(): Context;
  getDebugState(): TDebugState;

  /** Ingest the first snapshot (Ready). */
  commitReady(snapshot: ReadySnapshot<Context>): void;
  /** Ingest a subsequent snapshot (State). */
  commitState(snapshot: StateSnapshot): void;
  /** Ingest a debug-state change. */
  commitDebugState(debugState: TDebugState): void;

  /**
   * Settle `ready()` with a failure. The failure is sticky: later calls to
   * `ready()` reject with the same reason, even if a Ready snapshot races in.
   */
  failReady(reason: unknown): void;
  failPendingDispatches(reason: unknown): void;

  /**
   * Register a dispatch before sending it. Throws when the client is not ready
   * (so no message is sent). The returned promise resolves after the commit
   * snapshot has been delivered to state subscribers, or rejects when the
   * transport reports a failed dispatch.
   */
  beginDispatch(id?: number): PendingDispatch;
  /** Settle a pending dispatch from a transport ack. No-op when already settled. */
  settleDispatch(id: number, ok: boolean): void;
  /** Reject a pending dispatch with a custom reason (e.g. a transport send failure). */
  rejectDispatch(id: number, reason: unknown): void;
}

/**
 * Shared snapshot / subscription / ready / dispatchAsync bookkeeping.
 *
 * Transport-agnostic: the browser client feeds it messages received from its
 * worker, and an in-process client can feed it the engine's callbacks directly.
 * It owns no browser API (no worker transport, storage implementation, cross-tab
 * channel or page navigation).
 */
export function createClientState<Context>({
  notReadyMessage = "Client not ready",
  alreadyInitializedMessage = "Client already initialized",
}: ClientStateParams = {}): TClientState<Context> {
  const stateSubscriptions = createSubscription<Uint8Array>();
  const derivedSubscriptions = createSubscription<Uint8Array>();
  const dispatchedSubscriptions = createSubscription<number>();
  const debugStateSubscriptions = createSubscription<TDebugState>();

  interface InternalState {
    version: number;
    content: Uint8Array;
    derived: Uint8Array;
    context: Context;
    debugState: TDebugState;
  }

  let state: InternalState | null = null;
  let readyDeferred: TDeferred<void> | null = createDeferred<void>();
  let readyFailure: { reason: unknown } | null = null;
  let dispatchSeq = 0;
  const pendingDispatches = new Map<
    number,
    { resolve: () => void; reject: (reason: unknown) => void }
  >();

  return {
    subscribeState: stateSubscriptions.subscribe,
    subscribeDerived: derivedSubscriptions.subscribe,
    subscribeDispatched: dispatchedSubscriptions.subscribe,
    subscribeDebugState: debugStateSubscriptions.subscribe,
    ready,
    isReady,
    getState,
    getStateVersion,
    getDerived,
    getContext,
    getDebugState,
    commitReady,
    commitState,
    commitDebugState,
    failReady,
    failPendingDispatches,
    beginDispatch,
    settleDispatch,
    rejectDispatch,
  };

  function ready(): Promise<void> {
    if (readyFailure !== null) {
      return Promise.reject(readyFailure.reason);
    }
    if (readyDeferred === null) {
      return Promise.resolve();
    }
    return readyDeferred.promise;
  }

  function isReady(): boolean {
    return readyFailure === null && readyDeferred === null;
  }

  function currentState(): InternalState {
    if (state === null) {
      throw new Error(notReadyMessage);
    }
    return state;
  }

  function getState(): Uint8Array {
    return currentState().content;
  }

  function getStateVersion(): number {
    return currentState().version;
  }

  function getDerived(): Uint8Array {
    return currentState().derived;
  }

  function getContext(): Context {
    return currentState().context;
  }

  function getDebugState(): TDebugState {
    return currentState().debugState;
  }

  function commitReady(snapshot: ReadySnapshot<Context>): void {
    if (readyDeferred !== null) {
      readyDeferred.resolve();
      readyDeferred = null;
    }
    if (state !== null) {
      throw new Error(alreadyInitializedMessage);
    }
    state = {
      version: 1,
      content: new Uint8Array(snapshot.content),
      derived: new Uint8Array(snapshot.derived),
      context: snapshot.context,
      debugState: snapshot.debugState ?? { outboxCount: 0, errors: [] },
    };
    derivedSubscriptions.emit(state.derived);
    stateSubscriptions.emit(state.content);
  }

  function commitState(snapshot: StateSnapshot): void {
    const current = currentState();
    current.content = new Uint8Array(snapshot.content);
    if (snapshot.derived !== undefined) {
      current.derived = new Uint8Array(snapshot.derived);
    }
    current.version++;
    // If this snapshot commits a dispatch, notify its subscribers now — with
    // `state.content` already pointing at the commit snapshot, but BEFORE the
    // snapshot is emitted to state subscribers. A main-thread optimistic layer
    // drops its overlay for the action here, so the `subscribeState` render
    // right after does not re-apply an action the snapshot already contains.
    // (Order matters: dispatched must fire before state.)
    if (snapshot.dispatchedId !== undefined) {
      dispatchedSubscriptions.emit(snapshot.dispatchedId);
    }
    // Derived rides along with the same snapshot, just before the state so the
    // state render is the final trigger.
    if (snapshot.derived !== undefined) {
      derivedSubscriptions.emit(current.derived);
    }
    stateSubscriptions.emit(current.content);
    // dispatchAsync resolves only AFTER the commit snapshot was delivered to
    // state subscribers. A transport ack may also settle it later; whichever
    // comes first wins.
    if (snapshot.dispatchedId !== undefined) {
      settleDispatch(snapshot.dispatchedId, true);
    }
  }

  function commitDebugState(debugState: TDebugState): void {
    const current = currentState();
    current.debugState = {
      outboxCount: debugState.outboxCount,
      errors: debugState.errors,
    };
    debugStateSubscriptions.emit(current.debugState);
  }

  function failReady(reason: unknown): void {
    // Only a client that has not delivered its first snapshot can fail its
    // ready() promise. Once resolved it stays resolved; after a failure it
    // stays rejected (readyFailure is sticky even if a Ready races in).
    if (readyFailure !== null || readyDeferred === null) {
      return;
    }
    readyFailure = { reason };
    readyDeferred.reject(reason);
    readyDeferred = null;
  }

  function beginDispatch(id?: number): PendingDispatch {
    if (!isReady()) {
      throw new Error("Cannot dispatch before client.ready()");
    }
    const dispatchId = id === undefined ? ++dispatchSeq : id;
    const promise = new Promise<void>((resolve, reject) => {
      pendingDispatches.set(dispatchId, { resolve, reject });
    });
    return { id: dispatchId, promise };
  }

  function settleDispatch(id: number, ok: boolean): void {
    const pending = pendingDispatches.get(id);
    if (!pending) {
      return;
    }
    pendingDispatches.delete(id);
    if (ok) {
      pending.resolve();
    } else {
      pending.reject(new Error("Dispatch failed to apply"));
    }
  }

  function rejectDispatch(id: number, reason: unknown): void {
    const pending = pendingDispatches.get(id);
    if (!pending) {
      return;
    }
    pendingDispatches.delete(id);
    pending.reject(reason);
  }

  function failPendingDispatches(reason: unknown): void {
    for (const { reject } of pendingDispatches.values()) {
      reject(reason);
    }
    pendingDispatches.clear();
  }
}
