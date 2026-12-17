import type { SessionData } from "../context/types.js";

export interface TabState {
  url: string;
  title?: string;
  active: boolean;
  scrollX?: number;
  scrollY?: number;
}

export interface SideEffect {
  method: string;
  url: string;
  resourceType: string;
  at: string;
}

export type CheckpointKind = "auto" | "manual";

export interface Checkpoint {
  id: string;
  sessionId: string;
  /** Monotonic per session. */
  seq: number;
  createdAt: string;
  /** User label, or "auto:navigate" / "auto:end". */
  label?: string;
  kind: CheckpointKind;
  tabs: TabState[];
  /** Cookies + storage, from the existing capture. */
  state: SessionData;
  /** Origins (scheme://host:port) known at capture, used to map hostname-keyed storage back. */
  origins: string[];
  /** True if any side effect happened at or before this checkpoint in its lineage. */
  dirty: boolean;
  sideEffectsSincePrev: SideEffect[];
  captureMs: number;
  /** True if any capture source failed or timed out. */
  partial: boolean;
  /** Checkpoint this lineage was restored or forked from. */
  parentId?: string;
  /** Fork branch this checkpoint was captured on, if any. */
  branchId?: string;
}

/** A checkpoint without its (potentially large, sensitive) state blob. */
export type CheckpointMeta = Omit<Checkpoint, "state"> & {
  cookieCount: number;
  storageOrigins: string[];
};

export interface RestoreReport {
  checkpointId: string;
  strategy: RestoreStrategy;
  restoredTabs: Array<{ url: string; active: boolean }>;
  failedTabs: Array<{ url: string; error: string }>;
  /** Cookies present after restore minus cookies in the checkpoint. */
  cookieDelta: number;
  /** Storage origins in the checkpoint that could not be written. */
  missingOrigins: string[];
  /** Side effects recorded after the target checkpoint that a restore cannot undo. */
  sideEffectsNotUndone: SideEffect[];
  warnings: string[];
  durationMs: number;
}

export type RestoreStrategy = "in-place" | "relaunch";

export type BranchStatus = "pending" | "running" | "success" | "failed";

export interface ForkBranch {
  id: string;
  index: number;
  status: BranchStatus;
  note?: string;
  startedAt?: string;
  finishedAt?: string;
  /** Instances mode: the session started on another steel-browser instance. */
  instance?: {
    baseUrl: string;
    sessionId?: string;
    debugUrl?: string;
    sessionViewerUrl?: string;
    websocketUrl?: string;
    error?: string;
  };
}

export type ForkMode = "sequential" | "instances";

export interface ForkRecord {
  id: string;
  sessionId: string;
  checkpointId: string;
  mode: ForkMode;
  createdAt: string;
  branches: ForkBranch[];
}
