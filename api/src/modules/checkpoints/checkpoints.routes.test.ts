import Fastify, { type FastifyInstance } from "fastify";
import type { Page } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schemas } from "../../plugins/schemas.js";
import { CheckpointService } from "../../services/checkpoints/checkpoint.service.js";
import { CheckpointStore } from "../../services/checkpoints/checkpoint.store.js";
import type { SessionService } from "../../services/session.service.js";
import checkpointsRoutes from "./checkpoints.routes.js";

const SESSION = "55555555-5555-4555-8555-555555555555";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

describe("checkpoint routes", () => {
  let app: FastifyInstance;
  const session = { id: SESSION, status: "live" };

  async function start() {
    const page = {
      url: () => "https://a.test/page",
      isClosed: () => false,
      evaluate: async () => ({ title: "A", scrollX: 0, scrollY: 0, focused: true, visible: true }),
    } as unknown as Page;
    const service = new CheckpointService(
      {
        captureBrowserState: async () => ({
          data: { cookies: [{ name: "sid", value: "secret-value", domain: "a.test" }] },
          partial: false,
          steps: "",
        }),
        getAllPages: async () => [page],
        getPrimaryPage: async () => page,
        getTrackedOrigins: () => [],
      },
      { id: () => session.id },
      new CheckpointStore({ maxPerSession: 10 }),
      logger,
    );
    app = Fastify();
    app.decorate("sessionService", { activeSession: session } as unknown as SessionService);
    app.decorate("checkpointService", service);
    for (const schema of schemas) app.addSchema(schema);
    await app.register(checkpointsRoutes, { prefix: "/v1" });
    await app.ready();
    return service;
  }

  afterEach(async () => {
    await app?.close();
    session.id = SESSION;
    session.status = "live";
  });

  it("creates, lists (without values) and gets checkpoints", async () => {
    const service = await start();
    const created = await app.inject({
      method: "POST",
      url: `/v1/sessions/${SESSION}/checkpoints`,
      payload: { label: "before submit" },
    });
    expect(created.statusCode).toBe(200);
    const checkpoint = created.json();
    expect(checkpoint).toMatchObject({
      sessionId: SESSION,
      seq: 1,
      kind: "manual",
      label: "before submit",
      tabs: [{ url: "https://a.test/page", title: "A", active: true }],
      dirty: false,
    });

    service.recordSideEffect(
      {
        method: "POST",
        url: "https://a.test/x",
        resourceType: "XHR",
        at: new Date().toISOString(),
      },
      SESSION,
    );
    const listed = await app.inject({ url: `/v1/sessions/${SESSION}/checkpoints` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().checkpoints).toMatchObject([{ id: checkpoint.id, cookieCount: 1 }]);
    expect(listed.json().pendingSideEffects).toMatchObject([{ method: "POST" }]);
    expect(listed.body).not.toContain("secret-value");

    const fetched = await app.inject({
      url: `/v1/sessions/${SESSION}/checkpoints/${checkpoint.id}`,
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().state.cookies[0].value).toBe("secret-value");
  });

  it("accepts a create request without a body", async () => {
    await start();
    const created = await app.inject({
      method: "POST",
      url: `/v1/sessions/${SESSION}/checkpoints`,
    });
    expect(created.statusCode).toBe(200);
  });

  it("returns the error contract for unknown checkpoints", async () => {
    await start();
    const response = await app.inject({ url: `/v1/sessions/${SESSION}/checkpoints/missing` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      success: false,
      code: "checkpoint_not_found",
      message: `Checkpoint missing not found for session ${SESSION}`,
    });
  });

  it("refuses to checkpoint or restore a session that is not live", async () => {
    await start();
    session.status = "idle";
    const create = await app.inject({ method: "POST", url: `/v1/sessions/${SESSION}/checkpoints` });
    expect(create.statusCode).toBe(409);
    expect(create.json().code).toBe("session_mismatch");

    session.status = "live";
    const restore = await app.inject({
      method: "POST",
      url: `/v1/sessions/other/restore`,
      payload: { checkpointId: "x" },
    });
    expect(restore.statusCode).toBe(409);
    expect(restore.json().code).toBe("session_mismatch");
  });

  it("validates the restore body", async () => {
    await start();
    const response = await app.inject({
      method: "POST",
      url: `/v1/sessions/${SESSION}/restore`,
      payload: { strategy: "teleport" },
    });
    expect(response.statusCode).toBe(400);
  });
});
