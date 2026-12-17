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
  parentId: z.string().optional().describe("Checkpoint this lineage was restored from"),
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

export type CreateCheckpointBody = z.infer<typeof CreateCheckpoint>;
export type RestoreCheckpointBody = z.infer<typeof RestoreCheckpoint>;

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
};

export default checkpointSchemas;
