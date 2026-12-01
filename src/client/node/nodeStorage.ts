import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Bookkeeping, Storage, StorageParams } from "../common/storage.ts";

/**
 * A Node.js filesystem `Storage` for the shared client engine.
 *
 * Mirrors the browser's OPFS storage: the same three-file model (meta JSON +
 * state bytes + derived bytes), the same fresh-bookkeeping recovery for a
 * missing/corrupt meta file, and the same "missing state/derived means empty
 * bytes" rule. Writes are atomic (write a temp file in the same directory, then
 * rename over the target), so an interrupted process cannot leave a half-written
 * meta or state file behind.
 *
 * `directory` is created lazily; it must exist (or be creatable) before the
 * first read. File names are relative to `directory` and must not contain
 * path separators.
 */
export interface NodeStorageParams extends StorageParams {
  /** Directory holding the three files. Created if missing. */
  directory: string;
}

export function createNodeStorage({
  directory,
  stateFileName,
  metaFileName,
  derivedFileName,
}: NodeStorageParams): Storage {
  let directoryReady: Promise<void> | null = null;

  return {
    readMeta,
    writeMeta,
    readState,
    writeState,
    readDerived,
    writeDerived,
    deleteState,
  };

  async function readMeta(): Promise<Bookkeeping> {
    await ensureDirectory();
    let text: string;
    try {
      text = await readFile(pathOf(metaFileName), "utf8");
    } catch (err) {
      if (isNotFound(err)) {
        return writeFreshMeta();
      }
      throw err;
    }
    if (text.trim() === "") {
      return writeFreshMeta();
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isBookkeeping(parsed)) {
        throw new Error("Invalid bookkeeping shape");
      }
      return normalizeMeta(parsed);
    } catch {
      // Corrupted or foreign meta (interrupted write, manual edit, …): start
      // fresh instead of failing every startup forever. This also mints a new
      // clientId, exactly like the browser storage.
      console.warn(
        `[node-storage] Corrupted meta file "${metaFileName}", starting with fresh bookkeeping`,
      );
      return writeFreshMeta();
    }
  }

  async function writeMeta(meta: Bookkeeping): Promise<void> {
    await atomicWrite(metaFileName, new TextEncoder().encode(JSON.stringify(meta)));
  }

  async function readState(): Promise<Uint8Array> {
    return readBytes(stateFileName);
  }

  async function writeState(content: Uint8Array): Promise<void> {
    await atomicWrite(stateFileName, content);
  }

  async function readDerived(): Promise<Uint8Array> {
    return readBytes(derivedFileName);
  }

  async function writeDerived(content: Uint8Array): Promise<void> {
    await atomicWrite(derivedFileName, content);
  }

  async function deleteState(): Promise<void> {
    await ensureDirectory();
    try {
      await unlink(pathOf(stateFileName));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async function readBytes(fileName: string): Promise<Uint8Array> {
    await ensureDirectory();
    try {
      return new Uint8Array(await readFile(pathOf(fileName)));
    } catch (err) {
      if (isNotFound(err)) return new Uint8Array(0);
      throw err;
    }
  }

  async function writeFreshMeta(): Promise<Bookkeeping> {
    const meta = createFreshMeta();
    await writeMeta(meta);
    return meta;
  }

  async function atomicWrite(fileName: string, data: Uint8Array): Promise<void> {
    await ensureDirectory();
    const target = pathOf(fileName);
    // Same directory → rename is atomic on the same filesystem.
    const temp = join(directory, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, data);
      await rename(temp, target);
    } catch (err) {
      await unlink(temp).catch(() => {
        // best-effort cleanup; the original error is the useful one
      });
      throw err;
    }
  }

  function pathOf(fileName: string): string {
    return join(directory, fileName);
  }

  function ensureDirectory(): Promise<void> {
    if (directoryReady === null) {
      directoryReady = mkdir(directory, { recursive: true }).then(
        () => undefined,
        (err: unknown) => {
          // Do not cache the failure: a later call (after the app fixed the
          // directory) should be able to retry.
          directoryReady = null;
          throw err;
        },
      );
    }
    return directoryReady;
  }
}

function createFreshMeta(): Bookkeeping {
  return {
    clientId: randomUUID(),
    hlc: null,
    outbox: [],
    errors: [],
    serverVersion: null,
    context: null,
  };
}

function normalizeMeta(meta: Bookkeeping): Bookkeeping {
  return {
    ...meta,
    hlc: meta.hlc ?? null,
    outbox: meta.outbox ?? [],
    errors: meta.errors ?? [],
    serverVersion: meta.serverVersion ?? null,
    context: meta.context ?? null,
  };
}

function isBookkeeping(value: unknown): value is Bookkeeping {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.clientId === "string" &&
    candidate.clientId.length > 0 &&
    (candidate.hlc === null || candidate.hlc === undefined || typeof candidate.hlc === "string") &&
    (candidate.serverVersion === null ||
      candidate.serverVersion === undefined ||
      typeof candidate.serverVersion === "string") &&
    (candidate.outbox === undefined || Array.isArray(candidate.outbox)) &&
    (candidate.errors === undefined || Array.isArray(candidate.errors)) &&
    (candidate.context === undefined ||
      candidate.context === null ||
      typeof candidate.context === "object")
  );
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  );
}
