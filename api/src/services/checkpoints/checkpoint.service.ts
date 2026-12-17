import type { FastifyBaseLogger } from "fastify";
import type { Page } from "puppeteer-core";
import { v4 as uuidv4 } from "uuid";
import { traceable } from "../../telemetry/tracer.js";
import { SESSION_DATA_TIMEOUT_MS, settleWithin } from "../cdp/utils/session-data.js";
import type { SessionDataReport } from "../cdp/utils/session-data.js";
import type { SessionData } from "../context/types.js";
import {
  keyStorageByOrigin,
  openTabs,
  restoreInPlace,
  type InPlaceResult,
  type RestoreTarget,
} from "./checkpoint.restore.js";
import { CheckpointStore } from "./checkpoint.store.js";
import type {
  Checkpoint,
  CheckpointKind,
  CheckpointMeta,
  RestoreReport,
  RestoreStrategy,
  SideEffect,
  TabState,
} from "./types.js";

export const DIRTY_RESTORE_MESSAGE =
  "Restoring browser state will not undo these requests on the site's servers.";

/** Per-source timeout for fast (auto) checkpoints. */
export const FAST_CAPTURE_TIMEOUT_MS = 2_000;
const TAB_PROBE_TIMEOUT_MS = 1_000;

export type CheckpointErrorCode =
  | "checkpoint_not_found"
  | "checkpoint_dirty"
  | "restore_failed"
  | "session_mismatch"
  | "invalid_fork"
  | "fork_not_found"
  | "branch_not_found"
  | "branch_running"
  | "fork_instance_not_allowed";

export class CheckpointError extends Error {
  constructor(
    public readonly code: CheckpointErrorCode,
    message: string,
    public readonly statusCode: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

/** The slice of CDPService that checkpoints need. CDPService satisfies it structurally. */
export interface CheckpointBrowser {
  captureBrowserState(options: {
    includeDisk: boolean;
    timeoutMs: number;
  }): Promise<SessionDataReport>;
  getAllPages(): Promise<Page[]>;
  getPrimaryPage(): Promise<Page>;
  getTrackedOrigins(): string[];
}

export interface CheckpointSessionInfo {
  id(): string;
}

export interface CaptureOptions {
  kind: CheckpointKind;
  label?: string;
  /** Fast: cookies + live page storage, 2s per source. Full: adds the on-disk profile read. */
  fast: boolean;
}

export interface RestoreOptions {
  force?: boolean;
  strategy?: RestoreStrategy;
  /** Tags the new lineage with a fork branch. */
  branchId?: string;
}

export interface CheckpointServiceOptions {
  /** Browser operations restore needs. Without it, restore fails with restore_failed. */
  restoreTarget?: RestoreTarget;
  /** Restarts the browser with the given context (strategy "relaunch"). */
  relaunch?: (sessionContext: SessionData) => Promise<void>;
  /** Age after which a restore warns that server-side state may have moved on. */
  staleMs?: number;
  now?: () => number;
}

interface Lineage {
  parentId?: string;
  branchId?: string;
  dirty: boolean;
  pending: SideEffect[];
}

export class CheckpointService {
  private readonly lineages = new Map<string, Lineage>();
  private queue: Promise<unknown> = Promise.resolve();
  private suspendAuto: () => () => void = () => () => undefined;

  constructor(
    private readonly browser: CheckpointBrowser,
    private readonly session: CheckpointSessionInfo,
    public readonly store: CheckpointStore,
    private readonly logger: FastifyBaseLogger,
    private readonly options: CheckpointServiceOptions = {},
  ) {}

  /** Lets restore pause auto capture so its own navigations don't create checkpoints. */
  public setAutoCaptureSuspender(suspend: () => () => void): void {
    this.suspendAuto = suspend;
  }

  /** Serializes work that touches lineage/seq so checkpoints stay ordered. */
  protected exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private lineage(sessionId: string): Lineage {
    let lineage = this.lineages.get(sessionId);
    if (!lineage) {
      lineage = { dirty: false, pending: [] };
      this.lineages.set(sessionId, lineage);
    }
    return lineage;
  }

  /** Buffers a side effect; the next checkpoint absorbs it and becomes dirty. */
  public recordSideEffect(sideEffect: SideEffect, sessionId: string = this.session.id()): void {
    this.lineage(sessionId).pending.push(sideEffect);
  }

  /** Side effects seen since the last checkpoint. */
  public pendingSideEffects(sessionId: string = this.session.id()): SideEffect[] {
    return [...this.lineage(sessionId).pending];
  }

  /**
   * Starts a new lineage rooted at `checkpoint` (after a restore). `carry` holds side effects
   * recorded while the restore ran (e.g. a POST a restored page made on load); they belong to
   * the new lineage and will make its next checkpoint dirty.
   */
  public resetLineage(checkpoint: Checkpoint, carry: SideEffect[] = [], branchId?: string): void {
    this.lineages.set(checkpoint.sessionId, {
      parentId: checkpoint.id,
      branchId,
      // A clean restore starts clean. Restoring a dirty checkpoint (with force) keeps
      // the flag: its state already reflects requests the server received.
      dirty: checkpoint.dirty,
      pending: carry,
    });
  }

  /** Frees a finished session's in-memory state; persisted checkpoints stay readable. */
  public releaseSession(sessionId: string): void {
    this.lineages.delete(sessionId);
    this.store.release(sessionId);
  }

  @traceable
  public capture(options: CaptureOptions): Promise<Checkpoint> {
    return this.exclusive(() => this.captureNow(options));
  }

  public list(sessionId: string): CheckpointMeta[] {
    return this.store.list(sessionId);
  }

  public get(sessionId: string, checkpointId: string): Checkpoint {
    const checkpoint = this.store.get(sessionId, checkpointId);
    if (!checkpoint) {
      throw new CheckpointError(
        "checkpoint_not_found",
        `Checkpoint ${checkpointId} not found for session ${sessionId}`,
        404,
      );
    }
    return checkpoint;
  }

  /**
   * Restores cookies, storage and tabs to `checkpointId`. Refuses a dirty checkpoint
   * (409 checkpoint_dirty) unless `force`, because rewinding the browser does not undo
   * requests the site already received.
   */
  @traceable
  public restore(
    sessionId: string,
    checkpointId: string,
    options: RestoreOptions = {},
  ): Promise<RestoreReport> {
    return this.exclusive(() => this.restoreNow(sessionId, checkpointId, options));
  }

  /**
   * Requests that had already reached a site when a dirty checkpoint was taken. Listed by
   * time across the whole session, so it may include requests from abandoned lineages; every
   * entry is still a request the server received before this checkpoint.
   */
  public sideEffectsBefore(checkpoint: Checkpoint): SideEffect[] {
    if (!checkpoint.dirty) return [];
    return this.store
      .all(checkpoint.sessionId)
      .filter((cp) => cp.seq <= checkpoint.seq)
      .flatMap((cp) => cp.sideEffectsSincePrev)
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  /**
   * Every side effect recorded after `checkpoint` was taken: those absorbed by later
   * checkpoints (seq is monotonic in time) plus ones not yet absorbed.
   */
  public sideEffectsAfter(checkpoint: Checkpoint): SideEffect[] {
    return [
      ...this.store
        .all(checkpoint.sessionId)
        .filter((cp) => cp.seq > checkpoint.seq)
        .flatMap((cp) => cp.sideEffectsSincePrev),
      ...this.lineage(checkpoint.sessionId).pending,
    ];
  }

  private async restoreNow(
    sessionId: string,
    checkpointId: string,
    { force = false, strategy = "in-place", branchId }: RestoreOptions,
  ): Promise<RestoreReport> {
    const checkpoint = this.get(sessionId, checkpointId);
    if (sessionId !== this.session.id()) {
      throw new CheckpointError(
        "session_mismatch",
        `Session ${sessionId} is not the live session in this browser`,
        409,
      );
    }
    if (checkpoint.dirty && !force) {
      throw new CheckpointError("checkpoint_dirty", DIRTY_RESTORE_MESSAGE, 409, {
        checkpointId,
        sideEffects: this.sideEffectsBefore(checkpoint),
      });
    }

    const started = Date.now();
    const sideEffectsNotUndone = this.sideEffectsAfter(checkpoint);
    const pendingBefore = this.lineage(sessionId).pending.length;
    const resume = this.suspendAuto();
    let result: InPlaceResult;
    try {
      result =
        strategy === "relaunch"
          ? await this.relaunchRestore(checkpoint)
          : await this.inPlaceRestore(checkpoint);
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error({ err: error, checkpointId }, "[Checkpoints] Restore failed");
      throw new CheckpointError("restore_failed", `Restore failed: ${message}`, 500, {
        checkpointId,
      });
    } finally {
      resume();
    }

    this.resetLineage(checkpoint, this.lineage(sessionId).pending.slice(pendingBefore), branchId);

    const warnings = [...result.warnings];
    const now = this.options.now?.() ?? Date.now();
    const ageMs = now - Date.parse(checkpoint.createdAt);
    const staleMs = this.options.staleMs ?? 30 * 60 * 1000;
    if (ageMs > staleMs) {
      warnings.push(
        `Checkpoint is ${Math.round(
          ageMs / 60000,
        )} minutes old; server-side sessions, CSRF tokens or carts may have expired.`,
      );
    }
    if (checkpoint.partial) {
      warnings.push("Checkpoint capture was partial; some cookies or storage may be missing.");
    }
    if (checkpoint.dirty)
      warnings.push(`Forced restore of a dirty checkpoint. ${DIRTY_RESTORE_MESSAGE}`);
    if (sideEffectsNotUndone.length) {
      warnings.push(
        `${sideEffectsNotUndone.length} request(s) sent after this checkpoint already reached the site and are not undone.`,
      );
    }
    if (result.missingOrigins.length) {
      warnings.push(`Storage could not be restored for: ${result.missingOrigins.join(", ")}`);
    }

    const report: RestoreReport = {
      checkpointId,
      strategy,
      restoredTabs: result.restoredTabs,
      failedTabs: result.failedTabs,
      cookieDelta: result.cookieCount - (checkpoint.state.cookies?.length ?? 0),
      missingOrigins: result.missingOrigins,
      sideEffectsNotUndone,
      warnings,
      durationMs: Date.now() - started,
    };
    this.logger.info(
      {
        checkpointId,
        strategy,
        tabs: report.restoredTabs.length,
        failedTabs: report.failedTabs.length,
        cookieDelta: report.cookieDelta,
        durationMs: report.durationMs,
      },
      `[Checkpoints] Restored checkpoint #${checkpoint.seq}`,
    );
    return report;
  }

  private requireTarget(): RestoreTarget {
    if (!this.options.restoreTarget) {
      throw new CheckpointError("restore_failed", "Restore is not available in this server", 500);
    }
    return this.options.restoreTarget;
  }

  private inPlaceRestore(checkpoint: Checkpoint): Promise<InPlaceResult> {
    return restoreInPlace(this.requireTarget(), checkpoint, this.logger);
  }

  private async relaunchRestore(checkpoint: Checkpoint): Promise<InPlaceResult> {
    const target = this.requireTarget();
    if (!this.options.relaunch) {
      throw new CheckpointError("restore_failed", "Relaunch restore is not available", 500);
    }
    // Upstream injection matches storage by `location.origin`; live-page storage is keyed by
    // hostname, so re-key it before handing it over.
    await this.options.relaunch(keyStorageByOrigin(checkpoint.state, checkpoint.origins));
    const tabs = await openTabs(target, await target.getPrimaryPage(), checkpoint.tabs);
    const cookies = await target.getCookies();
    return {
      ...tabs,
      cookieCount: cookies.length,
      missingOrigins: [],
      warnings: [
        ...tabs.warnings,
        "Relaunch restore re-applies the checkpoint's storage on every page load for the rest of this session (upstream sessionContext behavior).",
      ],
    };
  }

  private async captureNow({ kind, label, fast }: CaptureOptions): Promise<Checkpoint> {
    const sessionId = this.session.id();
    const started = Date.now();
    const timeoutMs = fast ? FAST_CAPTURE_TIMEOUT_MS : SESSION_DATA_TIMEOUT_MS;

    const [state, tabs] = await Promise.all([
      settleWithin(
        () => this.browser.captureBrowserState({ includeDisk: !fast, timeoutMs }),
        timeoutMs + 500,
      ),
      settleWithin(() => this.captureTabs(), timeoutMs),
    ]);

    const lineage = this.lineage(sessionId);
    const sideEffects = lineage.pending;
    lineage.pending = [];
    lineage.dirty = lineage.dirty || sideEffects.length > 0;

    const tabStates = tabs.status === "ok" ? tabs.value : [];
    const origins = new Set(this.browser.getTrackedOrigins());
    for (const tab of tabStates) origins.add(new URL(tab.url).origin);

    const checkpoint: Checkpoint = {
      id: uuidv4(),
      sessionId,
      seq: this.store.nextSeq(sessionId),
      createdAt: new Date().toISOString(),
      label,
      kind,
      tabs: tabStates,
      state: state.status === "ok" ? state.value.data : {},
      origins: [...origins].sort(),
      dirty: lineage.dirty,
      sideEffectsSincePrev: sideEffects,
      captureMs: Date.now() - started,
      partial: state.status !== "ok" || state.value.partial || tabs.status !== "ok",
      parentId: lineage.parentId,
      branchId: lineage.branchId,
    };

    const evicted = this.store.add(checkpoint);
    this.logger.info(
      {
        checkpointId: checkpoint.id,
        seq: checkpoint.seq,
        kind,
        captureMs: checkpoint.captureMs,
        partial: checkpoint.partial,
        dirty: checkpoint.dirty,
        evicted: evicted.length,
      },
      `[Checkpoints] Captured ${kind} checkpoint #${checkpoint.seq}`,
    );
    return checkpoint;
  }

  /** URL, title, scroll position and focus of every http(s) tab. */
  private async captureTabs(): Promise<TabState[]> {
    const pages = await this.browser.getAllPages();
    const primary = await this.browser.getPrimaryPage().catch(() => null);

    const probes = await Promise.all(
      pages.map(async (page) => {
        let url: string;
        try {
          url = page.url();
        } catch {
          return null;
        }
        if (!/^https?:\/\//i.test(url) || page.isClosed()) return null;

        const probe = await settleWithin(
          () =>
            page.evaluate(() => ({
              title: document.title,
              scrollX: window.scrollX,
              scrollY: window.scrollY,
              focused: document.hasFocus(),
              visible: document.visibilityState === "visible",
            })),
          TAB_PROBE_TIMEOUT_MS,
        );
        const info = probe.status === "ok" ? probe.value : undefined;
        return { page, url, info };
      }),
    );

    const live = probes.filter((p): p is NonNullable<typeof p> => p !== null);
    const activeIndex = pickActive(
      live.map((p) => ({
        focused: p.info?.focused ?? false,
        visible: p.info?.visible ?? false,
        primary: p.page === primary,
      })),
    );

    return live.map((p, index) => ({
      url: p.url,
      title: p.info?.title || undefined,
      active: index === activeIndex,
      scrollX: p.info?.scrollX,
      scrollY: p.info?.scrollY,
    }));
  }
}

/** Focused tab if exactly one; else the only visible tab; else the primary page; else the first. */
export function pickActive(
  tabs: Array<{ focused: boolean; visible: boolean; primary: boolean }>,
): number {
  if (tabs.length === 0) return -1;
  const focused = tabs.flatMap((t, i) => (t.focused ? [i] : []));
  if (focused.length === 1) return focused[0];
  const visible = tabs.flatMap((t, i) => (t.visible ? [i] : []));
  if (visible.length === 1) return visible[0];
  const primary = tabs.findIndex((t) => t.primary);
  return primary === -1 ? 0 : primary;
}
