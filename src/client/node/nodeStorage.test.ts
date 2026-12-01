import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bookkeeping } from "../common/storage.ts";
import { createNodeStorage } from "./nodeStorage.ts";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "dldc-sync-node-storage-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function createStorage(directoryName = directory) {
  return createNodeStorage({
    directory: directoryName,
    stateFileName: "state.json",
    metaFileName: "meta.json",
    derivedFileName: "derived.json",
  });
}

describe("createNodeStorage", () => {
  it("creates the directory and returns empty state/derived for missing files", async () => {
    const nested = join(directory, "does", "not", "exist");
    const storage = createStorage(nested);

    await expect(storage.readState()).resolves.toEqual(new Uint8Array(0));
    await expect(storage.readDerived()).resolves.toEqual(new Uint8Array(0));
    const meta = await storage.readMeta();
    expect(meta.clientId).toMatch(/[0-9a-f-]{36}/);
    expect(meta.outbox).toEqual([]);
    expect(meta.context).toBeNull();

    // A missing meta is written immediately, so the clientId is stable.
    const again = await storage.readMeta();
    expect(again.clientId).toBe(meta.clientId);
  });

  it("recovers from a corrupt meta file with fresh bookkeeping (stable afterwards)", async () => {
    const storage = createStorage();
    await writeFile(join(directory, "meta.json"), "{ not json", "utf8");

    const meta = await storage.readMeta();
    expect(meta.clientId).toMatch(/[0-9a-f-]{36}/);
    expect(meta.outbox).toEqual([]);

    const onDisk = JSON.parse(await readFile(join(directory, "meta.json"), "utf8")) as Bookkeeping;
    expect(onDisk.clientId).toBe(meta.clientId);
    await expect(storage.readMeta()).resolves.toEqual(meta);
  });

  it("recovers from an empty or malformed-shape meta file", async () => {
    const storage = createStorage();
    await writeFile(join(directory, "meta.json"), "", "utf8");
    const fromEmpty = await storage.readMeta();
    expect(fromEmpty.clientId).toMatch(/[0-9a-f-]{36}/);

    await writeFile(join(directory, "meta.json"), JSON.stringify({ hlc: null }), "utf8");
    const fromShape = await storage.readMeta();
    expect(fromShape.clientId).toMatch(/[0-9a-f-]{36}/);
    expect(fromShape.clientId).not.toBe(fromEmpty.clientId);
  });

  it("persists meta, state and derived with atomic writes", async () => {
    const storage = createStorage();
    const meta = await storage.readMeta();
    meta.context = { _context: { userId: "u1" } };
    await storage.writeMeta(meta);

    const state = new Uint8Array([1, 2, 3]);
    const derived = new Uint8Array([4, 5]);
    await storage.writeState(state);
    await storage.writeDerived(derived);

    await expect(storage.readMeta()).resolves.toEqual(meta);
    await expect(storage.readState()).resolves.toEqual(state);
    await expect(storage.readDerived()).resolves.toEqual(derived);

    // Atomic writes never leave temporary files behind.
    const entries = await readdir(directory);
    expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
    expect(entries.sort()).toEqual(["derived.json", "meta.json", "state.json"]);
  });

  it("overwrites the previous content", async () => {
    const storage = createStorage();
    await storage.writeState(new Uint8Array([1, 2, 3, 4]));
    await storage.writeState(new Uint8Array([9]));
    await expect(storage.readState()).resolves.toEqual(new Uint8Array([9]));
  });

  it("deletes the state file and treats it as empty afterwards", async () => {
    const storage = createStorage();
    await storage.writeState(new Uint8Array([1, 2]));
    await storage.deleteState();
    await expect(storage.readState()).resolves.toEqual(new Uint8Array(0));
    // Deleting a missing file is a no-op.
    await storage.deleteState();

    const entries = await readdir(directory);
    expect(entries).not.toContain("state.json");
  });
});
