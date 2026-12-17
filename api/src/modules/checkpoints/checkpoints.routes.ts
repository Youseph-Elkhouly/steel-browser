import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { $ref } from "../../plugins/schemas.js";
import {
  handleCreateCheckpoint,
  handleGetCheckpoint,
  handleListCheckpoints,
  handleRestoreCheckpoint,
} from "./checkpoints.controller.js";
import type { CreateCheckpointBody, RestoreCheckpointBody } from "./checkpoints.schema.js";

const errors = {
  404: $ref("CheckpointErrorResponse"),
  409: $ref("CheckpointErrorResponse"),
  500: $ref("CheckpointErrorResponse"),
};

async function routes(server: FastifyInstance) {
  server.post(
    "/sessions/:sessionId/checkpoints",
    {
      schema: {
        operationId: "create_checkpoint",
        description:
          "Capture a full checkpoint (cookies, storage and open tabs) of the live session. Includes the on-disk profile read, so it can take several seconds.",
        tags: ["Checkpoints"],
        summary: "Create a checkpoint",
        body: $ref("CreateCheckpoint"),
        response: { 200: $ref("Checkpoint"), ...errors },
      },
      // The label is optional, so accept a bare POST with no body.
      preValidation: async (request) => {
        request.body ??= {};
      },
    },
    async (
      request: FastifyRequest<{
        Params: { sessionId: string };
        Body: CreateCheckpointBody | undefined;
      }>,
      reply: FastifyReply,
    ) => handleCreateCheckpoint(server, request, reply),
  );

  server.get(
    "/sessions/:sessionId/checkpoints",
    {
      schema: {
        operationId: "list_checkpoints",
        description:
          "List a session's checkpoints (metadata only: no cookie or storage values) and side effects not yet absorbed by a checkpoint.",
        tags: ["Checkpoints"],
        summary: "List checkpoints",
        response: { 200: $ref("CheckpointList") },
      },
    },
    async (request: FastifyRequest<{ Params: { sessionId: string } }>, reply: FastifyReply) =>
      handleListCheckpoints(server, request, reply),
  );

  server.get(
    "/sessions/:sessionId/checkpoints/:checkpointId",
    {
      schema: {
        operationId: "get_checkpoint",
        description:
          "Get a checkpoint including its captured state. Contains cookie and storage values, like GET /sessions/:id/context.",
        tags: ["Checkpoints"],
        summary: "Get a checkpoint",
        response: { 200: $ref("Checkpoint"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string; checkpointId: string } }>,
      reply: FastifyReply,
    ) => handleGetCheckpoint(server, request, reply),
  );

  server.post(
    "/sessions/:sessionId/restore",
    {
      schema: {
        operationId: "restore_checkpoint",
        description:
          "Restore the live session to a checkpoint. Refuses a dirty checkpoint with 409 checkpoint_dirty unless force is set, because restoring browser state does not undo requests the site already received.",
        tags: ["Checkpoints"],
        summary: "Restore a checkpoint",
        body: $ref("RestoreCheckpoint"),
        response: { 200: $ref("RestoreReport"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string }; Body: RestoreCheckpointBody }>,
      reply: FastifyReply,
    ) => handleRestoreCheckpoint(server, request, reply),
  );
}

export default routes;
