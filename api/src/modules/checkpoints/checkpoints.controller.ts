import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CheckpointError } from "../../services/checkpoints/index.js";
import { openTabs } from "../../services/checkpoints/checkpoint.restore.js";
import type {
  CreateCheckpointBody,
  CreateForkBody,
  FinishBranchBody,
  OpenTabsBody,
  RestoreCheckpointBody,
} from "./checkpoints.schema.js";

type SessionParams = { sessionId: string };
type CheckpointParams = SessionParams & { checkpointId: string };

/** Maps CheckpointError to its status and the `{ success: false, code, message }` contract. */
export function sendCheckpointError(reply: FastifyReply, error: unknown) {
  if (error instanceof CheckpointError) {
    return reply.code(error.statusCode).send({
      success: false,
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  throw error;
}

function requireLiveSession(server: FastifyInstance, sessionId: string) {
  const active = server.sessionService.activeSession;
  if (active.id !== sessionId || active.status !== "live") {
    throw new CheckpointError(
      "session_mismatch",
      `Session ${sessionId} is not the live session in this browser`,
      409,
    );
  }
}

export async function handleCreateCheckpoint(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams; Body: CreateCheckpointBody | undefined }>,
  reply: FastifyReply,
) {
  try {
    requireLiveSession(server, request.params.sessionId);
    const checkpoint = await server.checkpointService.capture({
      kind: "manual",
      fast: false,
      label: request.body?.label,
    });
    return reply.send(checkpoint);
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleListCheckpoints(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams }>,
  reply: FastifyReply,
) {
  const { sessionId } = request.params;
  return reply.send({
    checkpoints: server.checkpointService.list(sessionId),
    pendingSideEffects:
      server.sessionService.activeSession.id === sessionId
        ? server.checkpointService.pendingSideEffects(sessionId)
        : [],
  });
}

export async function handleGetCheckpoint(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: CheckpointParams }>,
  reply: FastifyReply,
) {
  try {
    const { sessionId, checkpointId } = request.params;
    return reply.send(server.checkpointService.get(sessionId, checkpointId));
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleRestoreCheckpoint(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams; Body: RestoreCheckpointBody }>,
  reply: FastifyReply,
) {
  try {
    const { sessionId } = request.params;
    requireLiveSession(server, sessionId);
    const { checkpointId, force, strategy } = request.body;
    const report = await server.checkpointService.restore(sessionId, checkpointId, {
      force,
      strategy,
    });
    return reply.send(report);
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleCreateFork(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams; Body: CreateForkBody }>,
  reply: FastifyReply,
) {
  try {
    const fork = await server.forkService.createFork(request.params.sessionId, request.body);
    return reply.send(fork);
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleListForks(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams }>,
  reply: FastifyReply,
) {
  return reply.send({ forks: server.forkService.listForks(request.params.sessionId) });
}

export async function handleGetFork(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams & { forkId: string } }>,
  reply: FastifyReply,
) {
  try {
    return reply.send(server.forkService.getFork(request.params.sessionId, request.params.forkId));
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleStartBranch(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams & { branchId: string } }>,
  reply: FastifyReply,
) {
  try {
    const { sessionId, branchId } = request.params;
    requireLiveSession(server, sessionId);
    return reply.send(await server.forkService.startBranch(sessionId, branchId));
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

export async function handleFinishBranch(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams & { branchId: string }; Body: FinishBranchBody }>,
  reply: FastifyReply,
) {
  try {
    const { sessionId, branchId } = request.params;
    const { outcome, note } = request.body;
    return reply.send(server.forkService.finishBranch(sessionId, branchId, outcome, note));
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}

/**
 * Replaces the live session's tabs with the given ones (first in the primary page). Used by
 * fork instances to recreate a checkpoint's tabs; tabs left from an earlier session are closed.
 */
export async function handleOpenTabs(
  server: FastifyInstance,
  request: FastifyRequest<{ Params: SessionParams; Body: OpenTabsBody }>,
  reply: FastifyReply,
) {
  try {
    requireLiveSession(server, request.params.sessionId);
    const tabs = request.body.tabs.filter((tab) => /^https?:\/\//i.test(tab.url));
    const primary = await server.cdpService.getPrimaryPage();
    for (const page of await server.cdpService.getAllPages()) {
      if (page !== primary && !page.isClosed()) await page.close().catch(() => undefined);
    }
    const result = await openTabs(server.cdpService, primary, tabs);
    return reply.send(result);
  } catch (error) {
    return sendCheckpointError(reply, error);
  }
}
