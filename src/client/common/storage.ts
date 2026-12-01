export interface SanitizedAction {
  _action: unknown;
}

export interface SanitizedContext {
  _context: unknown; // sanitized context (not the original Context type)
}

export interface SanitizedOutboxAction {
  ts: string; // HLC timestamp string
  action: SanitizedAction; // sanitized action (not the original Action type)
  sent: boolean; // true once the HTTP dispatch returned 200 (persisted, shared across tabs)
}

export interface StoredError {
  id: string;
  ts: string; // ISO timestamp of last occurrence
  kind: "Startup" | "Dispatch" | "Send" | "Sync";
  message: string;
  stack: string;
  dedupKey?: string; // outbox.ts for Send, patch version for Sync
  count: number; // incremented on dedup hit (starts at 1)
}

export interface TDebugState {
  outboxCount: number;
  errors: StoredError[];
}

/**
 * The engine's persisted bookkeeping, stored next to the state and derived files.
 *
 * Distinct from the synced file content (the "state"), which the store holds as
 * an opaque ArrayBuffer. This is the per-origin metadata that all tabs share:
 * identity, the HLC clock, the outbox, error history, the version the state
 * corresponds to, and the last known context.
 */
export interface Bookkeeping {
  clientId: string; // UUID, separate from HLC
  hlc: string | null; // serialized last HLC timestamp
  outbox: SanitizedOutboxAction[];
  errors: StoredError[]; // local worker errors (not synced)
  serverVersion: string | null; // version ID of the state file
  context: SanitizedContext | null; // last known sanitized context (for offline startup fallback)
}

/**
 * Raw storage file access. Deliberately unaware of locking, versions or content —
 * the store owns all of that (see `createStore`), acquires the storage lock and
 * orchestrates the read-modify-write transactions against this interface.
 */
export interface Storage {
  readMeta(): Promise<Bookkeeping>;
  writeMeta(meta: Bookkeeping): Promise<void>;
  readState(): Promise<Uint8Array>;
  writeState(content: Uint8Array): Promise<void>;
  readDerived(): Promise<Uint8Array>;
  writeDerived(content: Uint8Array): Promise<void>;
  deleteState(): Promise<void>;
}

export interface StorageParams {
  /** File holding the synced app data (the state content). */
  stateFileName: string;
  /** File holding the engine bookkeeping (clientId, hlc, outbox, …). */
  metaFileName: string;
  /** File holding the derived value (always configured — derived is always on). */
  derivedFileName: string;
}
