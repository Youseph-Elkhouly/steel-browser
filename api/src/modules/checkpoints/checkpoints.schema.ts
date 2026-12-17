import { z } from "zod";
import { SessionContextSchema } from "../../services/context/types.js";

const TabState = z.object({
  url: z.string(),
  title: z.string().optional(),
  active: z.boolean(),
  scrollX: z.number().optional(),
  scrollY: z.number().optional(),
});

const SideEffect = z.object({
  method: z.string(),
  url: z.string(),
  resourceType: z.string(),
  at: z.string().describe("When the request was sent (ISO 8601)"),
});

const checkpointFields = {
  id: z.string(),
  sessionId: z.string(),
  seq: z.number().int().describe("Monotonic per session"),
  createdAt: z.string(),
  label: z.string().optional(),
  kind: z.enum(["auto", "manual"]),
  tabs: z.array(TabState),
  origins: z.array(z.string()).describe("Origins known when the checkpoint was captured"),
  dirty: z
    .boolean()
    .describe(
      "True if a request that may have changed server state happened at or before this checkpoint in its lineage",
    ),
  sideEffectsSincePrev: z.array(SideEffect),
  captureMs: z.number(),
  partial: z.boolean().describe("True if any capture source failed or timed out"),
  parentId: z.string().optional().describe("Checkpoint this lineage was restored or forked from"),
  branchId: z.string().optional().describe("Fork branch this checkpoint was captured on"),
};

const CheckpointMeta = z.object({
  ...checkpointFields,
  cookieCount: z.number().int(),
  storageOrigins: z.array(z.string()),
});

const Checkpoint = z.object({
  ...checkpointFields,
  state: SessionContextSchema.describe("Cookies and storage captured at this checkpoint"),
});

const CheckpointList = z.object({
  checkpoints: z.array(CheckpointMeta),
  pendingSideEffects: z
    .array(SideEffect)
    .describe("Side effects seen since the latest checkpoint; the next one will absorb them"),
});

const CreateCheckpoint = z.object({
  label: z.string().max(200).optional().describe("Human-readable label for this checkpoint"),
});

const CheckpointErrorResponse = z.object({
  success: z.literal(false),
  code: z.string().describe("checkpoint_not_found, checkpoint_dirty, restore_failed, ..."),
  message: z.string(),
  details: z.record(z.string(), z.any()).optional(),
});

const RestoreCheckpoint = z.object({
  checkpointId: z.string(),
  force: z
    .boolean()
    .optional()
    .describe("Restore even if the checkpoint is dirty (its side effects are not undone)"),
  strategy: z
    .enum(["in-place", "relaunch"])
    .optional()
    .describe(
      "in-place (default) keeps the browser process and CDP connections; relaunch restarts the browser with the checkpoint as sessionContext",
    ),
});

const RestoreReport = z.object({
  checkpointId: z.string(),
  strategy: z.enum(["in-place", "relaunch"]),
  restoredTabs: z.array(z.object({ url: z.string(), active: z.boolean() })),
  failedTabs: z.array(z.object({ url: z.string(), error: z.string() })),
  cookieDelta: z.number().int().describe("Cookies after restore minus cookies in the checkpoint"),
  missingOrigins: z.array(z.string()).describe("Storage origins that could not be written"),
  sideEffectsNotUndone: z
    .array(SideEffect)
    .describe("Requests recorded after the checkpoint; the site's servers still saw them"),
  warnings: z.array(z.string()),
  durationMs: z.number(),
});

const OpenTabs = z.object({
  tabs: z.array(TabState).min(1).max(20),
});

const OpenTabsResult = z.object({
  restoredTabs: z.array(z.object({ url: z.string(), active: z.boolean() })),
  failedTabs: z.array(z.object({ url: z.string(), error: z.string() })),
  warnings: z.array(z.string()),
});

const ForkBranch = z.object({
  id: z.string(),
  index: z.number().int(),
  status: z.enum(["pending", "running", "success", "failed"]),
  note: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  instance: z
    .object({
      baseUrl: z.string(),
      sessionId: z.string().optional(),
      debugUrl: z.string().optional(),
      sessionViewerUrl: z.string().optional(),
      websocketUrl: z.string().optional(),
      error: z.string().optional(),
    })
    .optional()
    .describe("Instances mode: the branch's session on another steel-browser instance"),
});

const ForkRecord = z.object({
  id: z.string(),
  sessionId: z.string(),
  checkpointId: z.string(),
  mode: z.enum(["sequential", "instances"]),
  createdAt: z.string(),
  branches: z.array(ForkBranch),
});

const ForkList = z.object({ forks: z.array(ForkRecord) });

const CreateFork = z.object({
  checkpointId: z.string(),
  n: z.number().int().min(1).max(5).describe("Number of branches (1-5)"),
  mode: z
    .enum(["sequential", "instances"])
    .optional()
    .describe(
      "sequential (default): branches run one after another in this browser. instances: each branch is a new session on another steel-browser instance",
    ),
  instances: z
    .array(z.string())
    .max(5)
    .optional()
    .describe(
      "Base URLs of other steel-browser instances (instances mode). Each must be listed in CHECKPOINT_FORK_INSTANCES; defaults to that list",
    ),
  force: z.boolean().optional().describe("Fork even from a dirty checkpoint"),
});

const FinishBranch = z.object({
  outcome: z.enum(["success", "failed"]),
  note: z.string().max(500).optional(),
});

const BranchStart = z.object({
  fork: ForkRecord,
  branch: ForkBranch,
  report: RestoreReport,
});

const BranchFinish = z.object({
  fork: ForkRecord,
  branch: ForkBranch,
});

export type CreateCheckpointBody = z.infer<typeof CreateCheckpoint>;
export type RestoreCheckpointBody = z.infer<typeof RestoreCheckpoint>;
export type CreateForkBody = z.infer<typeof CreateFork>;
export type FinishBranchBody = z.infer<typeof FinishBranch>;
export type OpenTabsBody = z.infer<typeof OpenTabs>;

export const checkpointSchemas = {
  TabState,
  SideEffect,
  Checkpoint,
  CheckpointMeta,
  CheckpointList,
  CreateCheckpoint,
  CheckpointErrorResponse,
  RestoreCheckpoint,
  RestoreReport,
  OpenTabs,
  OpenTabsResult,
  ForkBranch,
  ForkRecord,
  ForkList,
  CreateFork,
  FinishBranch,
  BranchStart,
  BranchFinish,
};

export default checkpointSchemas;
