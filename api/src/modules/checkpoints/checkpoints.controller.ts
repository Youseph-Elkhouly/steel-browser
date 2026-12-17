import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CheckpointError } from "../../services/checkpoints/index.js";
import type { CreateCheckpointBody, RestoreCheckpointBody } from "./checkpoints.schema.js";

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
