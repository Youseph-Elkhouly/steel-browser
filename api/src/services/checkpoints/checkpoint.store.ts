import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import path from "path";
import type { Checkpoint, CheckpointMeta, ForkRecord } from "./types.js";

export interface CheckpointStoreOptions {
  /** Directory for JSON persistence. Omit to keep checkpoints in memory only. */
  dir?: string;
  /** Max checkpoints per session. Oldest auto checkpoints are evicted first; manual ones never. */
  maxPerSession: number;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function assertSafeId(id: string, what: string): void {
  if (!SAFE_ID.test(id)) throw new Error(`Invalid ${what}: ${JSON.stringify(id)}`);
}

export function toMeta(checkpoint: Checkpoint): CheckpointMeta {
  const { state, ...rest } = checkpoint;
  const storageOrigins = new Set<string>([
    ...Object.keys(state.localStorage ?? {}),
    ...Object.keys(state.sessionStorage ?? {}),
    ...Object.keys(state.indexedDB ?? {}),
  ]);
  return {
    ...rest,
    cookieCount: state.cookies?.length ?? 0,
    storageOrigins: [...storageOrigins].sort(),
  };
}

/**
 * Per-session checkpoint + fork store. In memory, mirrored to
 * `<dir>/<sessionId>/<seq>-<id>.json` (and `forks/<forkId>.json`) when `dir` is set.
 * Files contain cookie values, so they are written 0600 inside 0700 directories.
 */
export class CheckpointStore {
  private readonly bySession = new Map<string, Checkpoint[]>();
  private readonly forks = new Map<string, Map<string, ForkRecord>>();
  private readonly loaded = new Set<string>();

  constructor(private readonly options: CheckpointStoreOptions) {}

  /** Adds a checkpoint and returns the ids evicted to respect the per-session cap. */
  public add(checkpoint: Checkpoint): string[] {
    assertSafeId(checkpoint.sessionId, "sessionId");
    assertSafeId(checkpoint.id, "checkpointId");
    const list = this.sessionList(checkpoint.sessionId);
    list.push(checkpoint);
    list.sort((a, b) => a.seq - b.seq);
    this.persist(checkpoint);

    const evicted: string[] = [];
    while (list.length > this.options.maxPerSession) {
      const index = list.findIndex((cp) => cp.kind === "auto");
      if (index === -1) break; // only manual checkpoints left: keep them all
      const [removed] = list.splice(index, 1);
      evicted.push(removed.id);
      this.unpersist(removed);
    }
    return evicted;
  }

  /**
   * Drops a session's checkpoints from memory. With persistence they reload from disk on the
   * next read; without it they are gone.
   */
  public release(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.forks.delete(sessionId);
    this.loaded.delete(sessionId);
  }

  public nextSeq(sessionId: string): number {
    const list = this.sessionList(sessionId);
    return list.length ? list[list.length - 1].seq + 1 : 1;
  }

  /** Metadata only: never includes the `state` blob. */
  public list(sessionId: string): CheckpointMeta[] {
    return this.sessionList(sessionId).map(toMeta);
  }

  public get(sessionId: string, checkpointId: string): Checkpoint | undefined {
    return this.sessionList(sessionId).find((cp) => cp.id === checkpointId);
  }

  public latest(sessionId: string): Checkpoint | undefined {
    const list = this.sessionList(sessionId);
    return list[list.length - 1];
  }

  /** Every checkpoint for a session, oldest first (includes state). Internal use only. */
  public all(sessionId: string): Checkpoint[] {
    return [...this.sessionList(sessionId)];
  }

  public saveFork(fork: ForkRecord): void {
    assertSafeId(fork.sessionId, "sessionId");
    assertSafeId(fork.id, "forkId");
    this.forkMap(fork.sessionId).set(fork.id, fork);
    if (!this.options.dir) return;
    const dir = path.join(this.options.dir, fork.sessionId, "forks");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, `${fork.id}.json`), JSON.stringify(fork), { mode: 0o600 });
  }

  public getFork(sessionId: string, forkId: string): ForkRecord | undefined {
    return this.forkMap(sessionId).get(forkId);
  }

  public listForks(sessionId: string): ForkRecord[] {
    return [...this.forkMap(sessionId).values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }

  private forkMap(sessionId: string): Map<string, ForkRecord> {
    this.load(sessionId);
    let map = this.forks.get(sessionId);
    if (!map) {
      map = new Map();
      this.forks.set(sessionId, map);
    }
    return map;
  }

  private sessionList(sessionId: string): Checkpoint[] {
    this.load(sessionId);
    let list = this.bySession.get(sessionId);
    if (!list) {
      list = [];
      this.bySession.set(sessionId, list);
    }
    return list;
  }

  private load(sessionId: string): void {
    if (this.loaded.has(sessionId)) return;
    this.loaded.add(sessionId);
    if (!this.options.dir || !SAFE_ID.test(sessionId)) return;

    const dir = path.join(this.options.dir, sessionId);
    const checkpoints: Checkpoint[] = [];
    for (const file of safeReaddir(dir)) {
      if (!file.endsWith(".json")) continue;
      const parsed = safeParse<Checkpoint>(path.join(dir, file));
      if (parsed?.id && parsed.sessionId === sessionId) checkpoints.push(parsed);
    }
    if (checkpoints.length) {
      checkpoints.sort((a, b) => a.seq - b.seq);
      this.bySession.set(sessionId, checkpoints);
    }

    const forkDir = path.join(dir, "forks");
    const forks = new Map<string, ForkRecord>();
    for (const file of safeReaddir(forkDir)) {
      const parsed = safeParse<ForkRecord>(path.join(forkDir, file));
      if (parsed?.id && parsed.sessionId === sessionId) forks.set(parsed.id, parsed);
    }
    if (forks.size) this.forks.set(sessionId, forks);
  }

  private fileFor(checkpoint: Checkpoint): string {
    return path.join(
      this.options.dir!,
      checkpoint.sessionId,
      `${String(checkpoint.seq).padStart(6, "0")}-${checkpoint.id}.json`,
    );
  }

  private persist(checkpoint: Checkpoint): void {
    if (!this.options.dir) return;
    const file = this.fileFor(checkpoint);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(checkpoint), { mode: 0o600 });
  }

  private unpersist(checkpoint: Checkpoint): void {
    if (!this.options.dir) return;
    rmSync(this.fileFor(checkpoint), { force: true });
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeParse<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}
