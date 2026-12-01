import { afterEach, describe, expect, it, vi } from "vitest";
import { createClientEngine, type EngineReadySnapshot } from "./engine.ts";
import type { Bookkeeping, Storage, TDebugState } from "./storage.ts";
import type { Lock } from "./store.ts";

type Action = { kind: "add"; id: string };
type Context = { userId: string };

interface TestState {
  ids: string[];
}

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decode = (bytes: Uint8Array): TestState =>
  bytes.byteLength === 0 ? { ids: [] } : (JSON.parse(new TextDecoder().decode(bytes)) as TestState);

const reducer = (
  file: Uint8Array,
  _context: Context,
  action: Action,
): { state: Uint8Array; derived: Uint8Array } => {
  const state = decode(file);
  state.ids.push(action.id);
  return { state: encode(state), derived: encode({ count: state.ids.length }) };
};

const derive = (file: Uint8Array): Uint8Array => encode({ count: decode(file).ids.length });

const EMPTY = new Uint8Array(0);

/** In-memory `Storage` injected into the core: no filesystem, no browser APIs. */
function createStorageMock(initial?: {
  context?: Bookkeeping["context"];
  state?: Uint8Array;
  derived?: Uint8Array;
}) {
  let meta: Bookkeeping = {
    clientId: "client-1",
    hlc: null,
    outbox: [],
    errors: [],
    serverVersion: null,
    context: initial?.context ?? null,
  };
  let state = initial?.state ?? EMPTY;
  let derived = initial?.derived ?? EMPTY;

  const storage: Storage = {
    readMeta: async () => meta,
    writeMeta: async (next) => {
      meta = next;
    },
    readState: async () => state,
    writeState: async (next) => {
      state = next;
    },
    readDerived: async () => derived,
    writeDerived: async (next) => {
      derived = next;
    },
    deleteState: async () => {
      state = EMPTY;
    },
  };

  return {
    storage,
    get meta() {
      return meta;
    },
    get state() {
      return state;
    },
  };
}

interface Harness {
  lockNames: string[];
  lock: Lock;
  fetchMock: ReturnType<typeof vi.fn>;
}

function createLockHarness(): Harness {
  const lockNames: string[] = [];
  const lock: Lock = async (name, fn) => {
    lockNames.push(name);
    return await fn();
  };
  const fetchMock = vi.fn(async () => new Response(new Uint8Array(0), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return { lockNames, lock, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createClientEngine (injected storage + lock, no browser APIs)", () => {
  it("starts in-process, emits Ready, dispatches optimistically and uses both injected locks", async () => {
    const storage = createStorageMock({ state: encode({ ids: [] }) });
    const { lockNames, lock } = createLockHarness();
    const initialState = storage.state;

    const states: Array<{ content: Uint8Array; derived: Uint8Array; dispatchedId?: number }> = [];
    const debugStates: TDebugState[] = [];
    let dispatchedCount = 0;

    let resolveReady!: (snapshot: EngineReadySnapshot<Context>) => void;
    const ready = new Promise<EngineReadySnapshot<Context>>((resolve) => {
      resolveReady = resolve;
    });

    const engine = createClientEngine<Action, Context>({
      storage: storage.storage,
      lock,
      isOnline: () => true,
      syncPath: (id) => `/api/client/${id}/sync`,
      dispatchPath: (id) => `/api/client/${id}/dispatch`,
      getContext: async () => ({ userId: "u1" }),
      getContextTimeoutMs: 1_000,
      getReducer: async () => reducer,
      getDerive: async () => derive,
      maxStoredErrors: 20,
      restoreAction: (data) => data as Action,
      sanitizeContext: (context) => context,
      restoreContext: (data) => data as Context,
      sendLockName: "test-send",
      opfsLockName: "test-opfs",
      onReady: resolveReady,
      onState: (content, derived, dispatchedId) => {
        states.push({ content, derived, dispatchedId });
      },
      onDebugState: (debugState) => debugStates.push(debugState),
      onDispatched: () => {
        dispatchedCount += 1;
      },
    });

    engine.start();
    const snapshot = await ready;

    expect(storage.state).toEqual(initialState);
    expect(snapshot.content).toEqual(initialState);
    expect(snapshot.derived).toEqual(derive(initialState));
    expect(snapshot.context).toEqual({ userId: "u1" });
    expect(snapshot.sanitizedContext).toEqual({ _context: { userId: "u1" } });
    expect(snapshot.debugState).toEqual({ outboxCount: 0, errors: [] });
    // `loadInitial` + `saveContext` both run under the injected store lock, and
    // the sender runs under the injected send lock.
    expect(lockNames.filter((name) => name === "test-opfs").length).toBeGreaterThanOrEqual(1);
    expect(lockNames).toContain("test-send");
    expect(debugStates).toContainEqual({ outboxCount: 0, errors: [] });

    await expect(engine.dispatch({ _action: { kind: "add", id: "a" } })).resolves.toBe(true);

    expect(states).toHaveLength(1);
    expect(decode(states[0].content)).toEqual({ ids: ["a"] });
    expect(new TextDecoder().decode(states[0].derived)).toBe(JSON.stringify({ count: 1 }));
    expect(dispatchedCount).toBe(1);
    expect(storage.meta.outbox).toHaveLength(1);
    expect(storage.meta.outbox[0].action).toEqual({ _action: { kind: "add", id: "a" } });

    engine.stop();
  });

  it("resolves the startup context from storage when offline", async () => {
    const storage = createStorageMock({
      context: { _context: { userId: "saved" } },
      state: encode({ ids: ["saved"] }),
    });
    const { lock } = createLockHarness();
    const getContext = vi.fn(async () => ({ userId: "network" }));

    let resolveReady!: (snapshot: EngineReadySnapshot<Context>) => void;
    const ready = new Promise<EngineReadySnapshot<Context>>((resolve) => {
      resolveReady = resolve;
    });

    const engine = createClientEngine<Action, Context>({
      storage: storage.storage,
      lock,
      isOnline: () => false,
      syncPath: () => "/sync",
      dispatchPath: () => "/dispatch",
      getContext,
      getContextTimeoutMs: 1_000,
      getReducer: async () => reducer,
      getDerive: async () => derive,
      maxStoredErrors: 20,
      restoreAction: (data) => data as Action,
      sanitizeContext: (context) => context,
      restoreContext: (data) => data as Context,
      sendLockName: "test-send",
      opfsLockName: "test-opfs",
      onReady: resolveReady,
    });

    engine.start();
    const snapshot = await ready;

    expect(getContext).not.toHaveBeenCalled();
    expect(snapshot.context).toEqual({ userId: "saved" });
    expect(decode(snapshot.content)).toEqual({ ids: ["saved"] });

    engine.stop();
  });

  it("reports startup failure when no context is available", async () => {
    const storage = createStorageMock();
    const { lock } = createLockHarness();

    let resolveFailed!: (error: unknown) => void;
    const failed = new Promise<unknown>((resolve) => {
      resolveFailed = resolve;
    });

    const engine = createClientEngine<Action, Context>({
      storage: storage.storage,
      lock,
      isOnline: () => true,
      syncPath: () => "/sync",
      dispatchPath: () => "/dispatch",
      getContext: async () => null,
      getContextTimeoutMs: 1_000,
      getReducer: async () => reducer,
      getDerive: async () => derive,
      maxStoredErrors: 20,
      restoreAction: (data) => data as Action,
      sanitizeContext: (context) => context,
      restoreContext: (data) => data as Context,
      sendLockName: "test-send",
      opfsLockName: "test-opfs",
      onReady: () => {
        throw new Error("should not be ready");
      },
      onInitFailed: resolveFailed,
    });

    engine.start();
    const error = await failed;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("No context available");

    engine.stop();
  });
});
