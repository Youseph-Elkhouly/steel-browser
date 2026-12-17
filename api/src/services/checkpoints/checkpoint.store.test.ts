import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointStore, toMeta } from "./checkpoint.store.js";
import type { Checkpoint, CheckpointKind } from "./types.js";

const SESSION = "11111111-1111-4111-8111-111111111111";

function checkpoint(seq: number, kind: CheckpointKind = "auto"): Checkpoint {
  return {
    id: `cp-${seq}`,
    sessionId: SESSION,
    seq,
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    kind,
    label: kind === "auto" ? "auto:navigate" : `manual ${seq}`,
    tabs: [{ url: `https://example.com/${seq}`, active: true }],
    state: {
      cookies: [{ name: "sid", value: "secret", domain: "example.com" }],
      localStorage: { "example.com": { k: "v" } },
    },
    origins: ["https://example.com"],
    dirty: false,
    sideEffectsSincePrev: [],
    captureMs: 5,
    partial: false,
  };
}

const dirs: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "steel-cp-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("CheckpointStore", () => {
  it("evicts the oldest auto checkpoints first and never manual ones", () => {
    const store = new CheckpointStore({ maxPerSession: 3 });
    store.add(checkpoint(1, "manual"));
    store.add(checkpoint(2));
    store.add(checkpoint(3));
    const evicted = store.add(checkpoint(4));
    expect(evicted).toEqual(["cp-2"]);
    expect(store.list(SESSION).map((m) => m.id)).toEqual(["cp-1", "cp-3", "cp-4"]);
  });

  it("keeps manual checkpoints even when the cap is exceeded", () => {
    const store = new CheckpointStore({ maxPerSession: 2 });
    for (const seq of [1, 2, 3]) store.add(checkpoint(seq, "manual"));
    expect(store.list(SESSION)).toHaveLength(3);
  });

  it("lists metadata without state blobs", () => {
    const store = new CheckpointStore({ maxPerSession: 10 });
    store.add(checkpoint(1));
    const [meta] = store.list(SESSION);
    expect(meta).not.toHaveProperty("state");
    expect(meta.cookieCount).toBe(1);
    expect(meta.storageOrigins).toEqual(["example.com"]);
    expect(JSON.stringify(meta)).not.toContain("secret");
  });

  it("assigns monotonic sequence numbers", () => {
    const store = new CheckpointStore({ maxPerSession: 10 });
    expect(store.nextSeq(SESSION)).toBe(1);
    store.add(checkpoint(1));
    store.add(checkpoint(2));
    expect(store.nextSeq(SESSION)).toBe(3);
  });

  it("round-trips checkpoints through JSON persistence with private permissions", () => {
    const dir = tempDir();
    const first = new CheckpointStore({ dir, maxPerSession: 10 });
    first.add(checkpoint(1, "manual"));
    first.add(checkpoint(2));
    const files = readdirSync(path.join(dir, SESSION)).filter((f) => f.endsWith(".json"));
    expect(files).toEqual(["000001-cp-1.json", "000002-cp-2.json"]);
    const file = path.join(dir, SESSION, files[0]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).id).toBe("cp-1");

    const second = new CheckpointStore({ dir, maxPerSession: 10 });
    expect(second.list(SESSION).map((m) => m.id)).toEqual(["cp-1", "cp-2"]);
    expect(second.get(SESSION, "cp-2")?.state.cookies?.[0].value).toBe("secret");
    expect(second.nextSeq(SESSION)).toBe(3);
  });

  it("release() drops memory but persisted checkpoints reload from disk", () => {
    const persisted = new CheckpointStore({ dir: tempDir(), maxPerSession: 10 });
    persisted.add(checkpoint(1));
    persisted.release(SESSION);
    expect(persisted.list(SESSION).map((m) => m.id)).toEqual(["cp-1"]);

    const memoryOnly = new CheckpointStore({ maxPerSession: 10 });
    memoryOnly.add(checkpoint(1));
    memoryOnly.release(SESSION);
    expect(memoryOnly.list(SESSION)).toEqual([]);
  });

  it("deletes evicted checkpoint files", () => {
    const dir = tempDir();
    const store = new CheckpointStore({ dir, maxPerSession: 1 });
    store.add(checkpoint(1));
    store.add(checkpoint(2));
    expect(readdirSync(path.join(dir, SESSION))).toEqual(["000002-cp-2.json"]);
  });

  it("rejects ids that could escape the data directory", () => {
    const store = new CheckpointStore({ dir: tempDir(), maxPerSession: 10 });
    expect(() => store.add({ ...checkpoint(1), sessionId: "../etc" })).toThrow(/Invalid sessionId/);
  });

  it("toMeta reports storage origins across storage kinds", () => {
    const meta = toMeta({
      ...checkpoint(1),
      state: { sessionStorage: { "b.com": {} }, indexedDB: { "a.com": [] } },
    });
    expect(meta.storageOrigins).toEqual(["a.com", "b.com"]);
    expect(meta.cookieCount).toBe(0);
  });
});

describe("CheckpointStore forks", () => {
  const fork = {
    id: "fork-1",
    sessionId: SESSION,
    checkpointId: "cp-1",
    mode: "sequential" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    branches: [{ id: "b1", index: 0, status: "pending" as const }],
  };

  it("saves, lists and round-trips forks through persistence", () => {
    const dir = tempDir();
    const store = new CheckpointStore({ dir, maxPerSession: 10 });
    store.saveFork(fork);
    store.saveFork({ ...fork, id: "fork-0", createdAt: "2025-12-31T00:00:00.000Z" });
    expect(store.listForks(SESSION).map((f) => f.id)).toEqual(["fork-0", "fork-1"]);
    expect(statSync(path.join(dir, SESSION, "forks", "fork-1.json")).mode & 0o777).toBe(0o600);

    const reloaded = new CheckpointStore({ dir, maxPerSession: 10 });
    expect(reloaded.getFork(SESSION, "fork-1")).toEqual(fork);
  });

  it("does not treat the forks directory as a checkpoint", () => {
    const dir = tempDir();
    const store = new CheckpointStore({ dir, maxPerSession: 10 });
    store.add(checkpoint(1));
    store.saveFork(fork);
    expect(new CheckpointStore({ dir, maxPerSession: 10 }).list(SESSION)).toHaveLength(1);
  });

  it("rejects unsafe fork ids", () => {
    const store = new CheckpointStore({ dir: tempDir(), maxPerSession: 10 });
    expect(() => store.saveFork({ ...fork, id: "../x" })).toThrow(/Invalid forkId/);
  });
});
