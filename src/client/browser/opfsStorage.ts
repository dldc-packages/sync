import type { Bookkeeping, Storage, StorageParams } from "../common/storage.ts";

/**
 * OPFS-backed `Storage`. This is the browser implementation of the injected
 * storage layer: the engine core only knows the `Storage` interface, so a
 * different environment (e.g. Node) can supply its own files/SQLite storage.
 */
export function createStorage({
  stateFileName,
  metaFileName,
  derivedFileName,
}: StorageParams): Storage {
  return {
    readMeta,
    writeMeta,
    readState,
    writeState,
    readDerived,
    writeDerived,
    deleteState,
  };

  // --- Helpers ---

  async function readMeta(): Promise<Bookkeeping> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(metaFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      const size = accessHandle.getSize();
      if (size === 0) {
        // Persist the new meta immediately so clientId is saved
        const newMeta = createFreshMeta();
        writeMetaAt(accessHandle, newMeta);
        return newMeta;
      }
      try {
        const bytes = new Uint8Array(size);
        accessHandle.read(bytes, { at: 0 });
        const restored = JSON.parse(new TextDecoder().decode(bytes)) as Bookkeeping;
        return {
          ...restored,
          context: restored.context ?? null,
          errors: restored.errors ?? [],
        };
      } catch {
        // Corrupted or foreign meta (interrupted write, quota failure mid-flush,
        // eviction, …): start fresh instead of failing every startup forever.
        console.warn(
          `[storage] Corrupted meta file "${metaFileName}", starting with fresh bookkeeping`,
        );
        const newMeta = createFreshMeta();
        writeMetaAt(accessHandle, newMeta);
        return newMeta;
      }
    } finally {
      accessHandle.close();
    }
  }

  function createFreshMeta(): Bookkeeping {
    return {
      clientId: crypto.randomUUID(),
      hlc: null,
      outbox: [],
      errors: [],
      serverVersion: null,
      context: null,
    };
  }

  async function writeMeta(meta: Bookkeeping): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(metaFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      writeMetaAt(accessHandle, meta);
    } finally {
      accessHandle.close();
    }
  }

  function writeMetaAt(accessHandle: FileSystemSyncAccessHandle, meta: Bookkeeping): void {
    accessHandle.truncate(0);
    const bytes = new TextEncoder().encode(JSON.stringify(meta));
    accessHandle.write(bytes, { at: 0 });
    accessHandle.flush();
  }

  async function readState(): Promise<Uint8Array> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(stateFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      const size = accessHandle.getSize();
      if (size === 0) return new Uint8Array(0);
      const buffer = new Uint8Array(size);
      accessHandle.read(buffer, { at: 0 });
      return buffer;
    } finally {
      accessHandle.close();
    }
  }

  async function writeState(content: Uint8Array): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(stateFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      accessHandle.truncate(0);
      accessHandle.write(content, { at: 0 });
      accessHandle.flush();
    } finally {
      accessHandle.close();
    }
  }

  async function readDerived(): Promise<Uint8Array> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(derivedFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      const size = accessHandle.getSize();
      if (size === 0) return new Uint8Array(0);
      const buffer = new Uint8Array(size);
      accessHandle.read(buffer, { at: 0 });
      return buffer;
    } finally {
      accessHandle.close();
    }
  }

  async function writeDerived(content: Uint8Array): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(derivedFileName, { create: true });
    const accessHandle = await handle.createSyncAccessHandle();
    try {
      accessHandle.truncate(0);
      accessHandle.write(content, { at: 0 });
      accessHandle.flush();
    } finally {
      accessHandle.close();
    }
  }

  async function deleteState(): Promise<void> {
    const root = await navigator.storage.getDirectory();
    try {
      await root.removeEntry(stateFileName);
    } catch {
      // file may not exist
    }
  }
}
