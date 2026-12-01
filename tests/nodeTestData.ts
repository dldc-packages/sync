import type { TDerive, TRestoreAction, TSanitizeAction, TStoreReducer } from "../src/shared.ts";

/** Tiny JSON app data used by the Node client tests. */
export interface Item {
  id: string;
}

export interface StateDoc {
  items: Item[];
}

export interface DerivedDoc {
  count: number;
  ids: string[];
}

export type Action = { kind: "add"; id: string };
export type Context = { userId: string };

const EMPTY_STATE: StateDoc = { items: [] };
const EMPTY_DERIVED: DerivedDoc = { count: 0, ids: [] };

export function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export function decodeState(bytes: Uint8Array): StateDoc {
  if (bytes.byteLength === 0) return { items: [] };
  return JSON.parse(new TextDecoder().decode(bytes)) as StateDoc;
}

export function decodeDerived(bytes: Uint8Array): DerivedDoc {
  if (bytes.byteLength === 0) return { count: 0, ids: [] };
  return JSON.parse(new TextDecoder().decode(bytes)) as DerivedDoc;
}

export const derive: TDerive = (state, _prev) => {
  const doc = decodeState(state);
  return encode({ count: doc.items.length, ids: doc.items.map((item) => item.id) });
};

export const reducer: TStoreReducer<Action, Context> = (state, _ctx, action, currentDerived) => {
  const doc = state.byteLength === 0 ? { ...EMPTY_STATE, items: [] } : decodeState(state);
  const derived =
    currentDerived.byteLength === 0 ? { ...EMPTY_DERIVED, ids: [] } : decodeDerived(currentDerived);
  if (action.kind === "add") {
    doc.items.push({ id: action.id });
    derived.count = doc.items.length;
    derived.ids = doc.items.map((item) => item.id);
  }
  return { state: encode(doc), derived: encode(derived) };
};

export const sanitizeAction: TSanitizeAction<Action> = (action) => action;
export const restoreAction: TRestoreAction<Action> = (data) => data as Action;
export const sanitizeContext = (context: Context): unknown => context;
export const restoreContext = (data: unknown): Context => data as Context;
