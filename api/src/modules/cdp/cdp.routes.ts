import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { $ref } from "../../plugins/schemas.js";
import cdpSchemas from "./cdp.schemas.js";

async function routes(server: FastifyInstance) {
  server.get(
    "/devtools/inspector.html",
    {
      schema: {
        operationId: "getDevtoolsUrl",
        description: "Get the URL for the DevTools inspector",
        tags: ["CDP"],
        summary: "Get the URL for the DevTools inspector",
        querystring: $ref("GetDevtoolsUrlSchema"),
      },
    },
    async (
      request: FastifyRequest<{ Querystring: z.infer<typeof cdpSchemas.GetDevtoolsUrlSchema> }>,
      reply: FastifyReply,
    ) => {
      return reply.redirect(
        `${server.cdpService.getDebuggerUrl()}?ws=${server.cdpService
          .getDebuggerWsUrl(request.query.pageId)
          .replace("ws:", "")}`,
      );
    },
  );
}

export default routes;

/**
 * Serves Chrome's DevTools frontend at `/devtools/*` (no /v1 prefix: the debugger URL and the
 * frontend's own relative requests use this path). Page websockets on the same path are proxied
 * by the browser socket plugin.
 */
export async function devtoolsProxyRoutes(server: FastifyInstance) {
  server.get("/devtools/*", { schema: { hide: true } }, (request, reply) => {
    reply.hijack();
    server.cdpService.proxyDevtoolsHttp(request.raw, reply.raw);
  });
}
