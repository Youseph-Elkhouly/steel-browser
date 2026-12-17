import type { FastifyBaseLogger } from "fastify";
import { v4 as uuidv4 } from "uuid";
import { keyStorageByOrigin } from "./checkpoint.restore.js";
import {
  CheckpointError,
  DIRTY_RESTORE_MESSAGE,
  type CheckpointService,
} from "./checkpoint.service.js";
import type { Checkpoint, ForkBranch, ForkMode, ForkRecord, RestoreReport } from "./types.js";

export const MAX_BRANCHES = 5;
const REMOTE_TIMEOUT_MS = 90_000;

/** Session-create fields forwarded to other instances so branches start from the same config. */
export interface ForwardedSessionConfig {
  userAgent?: string;
  proxyUrl?: string;
  dimensions?: { width: number; height: number };
  timezone?: string;
  blockAds?: boolean;
  deviceConfig?: { device: "desktop" | "mobile" };
  checkpoints?: { auto?: boolean; onEnd?: boolean };
}

export interface ForkServiceOptions {
  /** Base URLs of instances that may receive forks (CHECKPOINT_FORK_INSTANCES). */
  allowedInstances: string[];
  /** Config of `sessionId` if it is the live session (else {}), forwarded to instance branches. */
  sessionConfig: (sessionId: string) => ForwardedSessionConfig;
  fetch?: typeof fetch;
  logger: FastifyBaseLogger;
}

export interface CreateForkOptions {
  checkpointId: string;
  n: number;
  mode?: ForkMode;
  instances?: string[];
  force?: boolean;
}

/** Normalizes a base URL for allowlist comparison: origin + path without trailing slash. */
export function normalizeBaseUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function parseInstanceAllowlist(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => normalizeBaseUrl(s.trim()))
    .filter((s): s is string => s !== null);
}

/**
 * Forks a session from a checkpoint into N branches.
 *
 * - `sequential`: one browser, branches run one after another. Each branch start restores the
 *   checkpoint and tags the new lineage with the branch id; finish records the outcome.
 * - `instances`: each branch is a new session on another steel-browser instance, created with
 *   the checkpoint as `sessionContext` and the same config, then its tabs are opened there.
 */
export class ForkService {
  constructor(
    private readonly checkpoints: CheckpointService,
    private readonly options: ForkServiceOptions,
  ) {}

  public async createFork(sessionId: string, request: CreateForkOptions): Promise<ForkRecord> {
    const checkpoint = this.checkpoints.get(sessionId, request.checkpointId);
    const n = request.n;
    if (!Number.isInteger(n) || n < 1 || n > MAX_BRANCHES) {
      throw new CheckpointError("invalid_fork", `n must be between 1 and ${MAX_BRANCHES}`, 400);
    }
    if (checkpoint.dirty && !request.force) {
      throw new CheckpointError("checkpoint_dirty", DIRTY_RESTORE_MESSAGE, 409, {
        checkpointId: checkpoint.id,
        sideEffects: this.checkpoints.sideEffectsBefore(checkpoint),
      });
    }

    const mode = request.mode ?? "sequential";
    const fork: ForkRecord = {
      id: uuidv4(),
      sessionId,
      checkpointId: checkpoint.id,
      mode,
      createdAt: new Date().toISOString(),
      branches: Array.from({ length: n }, (_, index) => ({
        id: uuidv4(),
        index,
        status: "pending" as const,
      })),
    };

    if (mode === "instances") {
      const targets = this.resolveInstances(request.instances, n);
      await Promise.all(
        fork.branches.map((branch, i) => this.startOnInstance(branch, targets[i], checkpoint)),
      );
    }

    this.checkpoints.store.saveFork(fork);
    return fork;
  }

  public getFork(sessionId: string, forkId: string): ForkRecord {
    const fork = this.checkpoints.store.getFork(sessionId, forkId);
    if (!fork) {
      throw new CheckpointError("fork_not_found", `Fork ${forkId} not found`, 404);
    }
    return fork;
  }

  public listForks(sessionId: string): ForkRecord[] {
    return this.checkpoints.store.listForks(sessionId);
  }

  /** Sequential mode: restores the fork's checkpoint into this browser for `branchId`. */
  public async startBranch(
    sessionId: string,
    branchId: string,
  ): Promise<{ fork: ForkRecord; branch: ForkBranch; report: RestoreReport }> {
    const { fork, branch } = this.findBranch(sessionId, branchId);
    if (fork.mode !== "sequential") {
      throw new CheckpointError(
        "invalid_fork",
        "Instance branches run on their own instances; connect to their websocketUrl instead",
        400,
      );
    }
    const running = fork.branches.find((b) => b.status === "running" && b.id !== branch.id);
    if (running) {
      throw new CheckpointError(
        "branch_running",
        `Branch ${running.index + 1} is still running; finish it first`,
        409,
        { branchId: running.id },
      );
    }

    // Dirtiness was checked (or forced) when the fork was created.
    const report = await this.checkpoints.restore(sessionId, fork.checkpointId, {
      force: true,
      branchId: branch.id,
    });
    branch.status = "running";
    branch.startedAt = new Date().toISOString();
    delete branch.finishedAt;
    delete branch.note;
    this.checkpoints.store.saveFork(fork);
    return { fork, branch, report };
  }

  public finishBranch(
    sessionId: string,
    branchId: string,
    outcome: "success" | "failed",
    note?: string,
  ): { fork: ForkRecord; branch: ForkBranch } {
    const { fork, branch } = this.findBranch(sessionId, branchId);
    branch.status = outcome;
    branch.finishedAt = new Date().toISOString();
    if (note) branch.note = note;
    this.checkpoints.store.saveFork(fork);
    return { fork, branch };
  }

  private findBranch(sessionId: string, branchId: string) {
    for (const fork of this.checkpoints.store.listForks(sessionId)) {
      const branch = fork.branches.find((b) => b.id === branchId);
      if (branch) return { fork, branch };
    }
    throw new CheckpointError("branch_not_found", `Branch ${branchId} not found`, 404);
  }

  private resolveInstances(requested: string[] | undefined, n: number): string[] {
    const allowed = new Set(this.options.allowedInstances);
    if (allowed.size === 0) {
      throw new CheckpointError(
        "fork_instance_not_allowed",
        "No fork instances are configured; set CHECKPOINT_FORK_INSTANCES",
        400,
      );
    }
    const targets = requested?.length
      ? requested.map((url) => normalizeBaseUrl(url))
      : [...allowed];
    const rejected = (requested ?? []).filter((_, i) => !targets[i] || !allowed.has(targets[i]!));
    if (rejected.length) {
      throw new CheckpointError(
        "fork_instance_not_allowed",
        "Instances must be listed in CHECKPOINT_FORK_INSTANCES",
        400,
        { rejected },
      );
    }
    if (targets.length < n) {
      throw new CheckpointError(
        "invalid_fork",
        `${n} branches need ${n} instances; ${targets.length} available`,
        400,
      );
    }
    return targets.slice(0, n) as string[];
  }

  private async startOnInstance(
    branch: ForkBranch,
    baseUrl: string,
    checkpoint: Checkpoint,
  ): Promise<void> {
    branch.instance = { baseUrl };
    const fetchImpl = this.options.fetch ?? fetch;
    const call = async <T>(path: string, body: unknown): Promise<T> => {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`${path} returned ${response.status}: ${text.slice(0, 200)}`);
      }
      return JSON.parse(text) as T;
    };

    try {
      const session = await call<{
        id: string;
        debugUrl?: string;
        sessionViewerUrl?: string;
        websocketUrl?: string;
      }>("/v1/sessions", {
        ...this.options.sessionConfig(checkpoint.sessionId),
        sessionContext: keyStorageByOrigin(checkpoint.state, checkpoint.origins),
      });
      Object.assign(branch.instance, {
        sessionId: session.id,
        debugUrl: session.debugUrl,
        sessionViewerUrl: session.sessionViewerUrl,
        websocketUrl: session.websocketUrl,
      });
      if (checkpoint.tabs.length) {
        await call(`/v1/sessions/${session.id}/open-tabs`, { tabs: checkpoint.tabs });
      }
      branch.status = "running";
      branch.startedAt = new Date().toISOString();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.warn({ baseUrl, err: message }, "[Checkpoints] Fork branch failed");
      branch.status = "failed";
      branch.instance.error = message;
    }
  }
}
