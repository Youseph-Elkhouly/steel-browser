import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { $ref } from "../../plugins/schemas.js";
import {
  handleCreateCheckpoint,
  handleCreateFork,
  handleFinishBranch,
  handleGetCheckpoint,
  handleGetFork,
  handleListCheckpoints,
  handleListForks,
  handleOpenTabs,
  handleRestoreCheckpoint,
  handleStartBranch,
} from "./checkpoints.controller.js";
import type {
  CreateCheckpointBody,
  CreateForkBody,
  FinishBranchBody,
  OpenTabsBody,
  RestoreCheckpointBody,
} from "./checkpoints.schema.js";

// No 400 entry: Fastify's own validation errors must keep their shape.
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

  server.post(
    "/sessions/:sessionId/fork",
    {
      schema: {
        operationId: "create_fork",
        description:
          "Fork the session from a checkpoint into N branches. sequential (default): a fork plan whose branches you start one at a time in this browser. instances: each branch becomes a new session on another steel-browser instance listed in CHECKPOINT_FORK_INSTANCES. Refuses a dirty checkpoint unless force is set.",
        tags: ["Checkpoints"],
        summary: "Fork from a checkpoint",
        body: $ref("CreateFork"),
        response: { 200: $ref("ForkRecord"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string }; Body: CreateForkBody }>,
      reply: FastifyReply,
    ) => handleCreateFork(server, request, reply),
  );

  server.get(
    "/sessions/:sessionId/forks",
    {
      schema: {
        operationId: "list_forks",
        description: "List a session's forks and their branches.",
        tags: ["Checkpoints"],
        summary: "List forks",
        response: { 200: $ref("ForkList") },
      },
    },
    async (request: FastifyRequest<{ Params: { sessionId: string } }>, reply: FastifyReply) =>
      handleListForks(server, request, reply),
  );

  server.get(
    "/sessions/:sessionId/fork/:forkId",
    {
      schema: {
        operationId: "get_fork",
        description: "Get a fork and the status and outcome of each branch.",
        tags: ["Checkpoints"],
        summary: "Get a fork",
        response: { 200: $ref("ForkRecord"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string; forkId: string } }>,
      reply: FastifyReply,
    ) => handleGetFork(server, request, reply),
  );

  server.post(
    "/sessions/:sessionId/fork/:branchId/start",
    {
      schema: {
        operationId: "start_fork_branch",
        description:
          "Sequential forks: restore the fork's checkpoint into the live session and tag new checkpoints with this branch. Fails with 409 branch_running while another branch of the fork is running.",
        tags: ["Checkpoints"],
        summary: "Start a fork branch",
        response: { 200: $ref("BranchStart"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string; branchId: string } }>,
      reply: FastifyReply,
    ) => handleStartBranch(server, request, reply),
  );

  server.post(
    "/sessions/:sessionId/fork/:branchId/finish",
    {
      schema: {
        operationId: "finish_fork_branch",
        description: "Record a branch's outcome.",
        tags: ["Checkpoints"],
        summary: "Finish a fork branch",
        body: $ref("FinishBranch"),
        response: { 200: $ref("BranchFinish"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{
        Params: { sessionId: string; branchId: string };
        Body: FinishBranchBody;
      }>,
      reply: FastifyReply,
    ) => handleFinishBranch(server, request, reply),
  );

  server.post(
    "/sessions/:sessionId/open-tabs",
    {
      schema: {
        operationId: "open_tabs",
        description:
          "Replace the live session's tabs with the given http(s) tabs (the first opens in the primary page). Used by instance forks to recreate a checkpoint's tabs.",
        tags: ["Checkpoints"],
        summary: "Replace tabs",
        body: $ref("OpenTabs"),
        response: { 200: $ref("OpenTabsResult"), ...errors },
      },
    },
    async (
      request: FastifyRequest<{ Params: { sessionId: string }; Body: OpenTabsBody }>,
      reply: FastifyReply,
    ) => handleOpenTabs(server, request, reply),
  );
}

export default routes;
