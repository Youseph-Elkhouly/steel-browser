import type { FastifyBaseLogger } from "fastify";
import type { Page } from "puppeteer-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { restoreInPlace, type RestoreTarget } from "./checkpoint.restore.js";
import { CheckpointService } from "./checkpoint.service.js";
import { CheckpointStore } from "./checkpoint.store.js";
import { ForkService, normalizeBaseUrl, parseInstanceAllowlist } from "./fork.service.js";

vi.mock("./checkpoint.restore.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./checkpoint.restore.js")>()),
  restoreInPlace: vi.fn(),
}));

const SESSION = "66666666-6666-4666-8666-666666666666";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

function setup(options: { allowed?: string[]; fetch?: typeof fetch } = {}) {
  const page = {
    url: () => "https://a.test/cart",
    isClosed: () => false,
    evaluate: async () => ({ title: "Cart", scrollX: 0, scrollY: 0, focused: true, visible: true }),
  } as unknown as Page;
  const checkpoints = new CheckpointService(
    {
      captureBrowserState: async () => ({
        data: {
          cookies: [{ name: "sid", value: "1", domain: "a.test" }],
          localStorage: { "a.test": { cart: "3" } },
        },
        partial: false,
        steps: "",
      }),
      getAllPages: async () => [page],
      getPrimaryPage: async () => page,
      getTrackedOrigins: () => ["https://a.test"],
    },
    { id: () => SESSION },
    new CheckpointStore({ maxPerSession: 50 }),
    logger,
    { restoreTarget: {} as RestoreTarget },
  );
  const forks = new ForkService(checkpoints, {
    allowedInstances: options.allowed ?? [],
    sessionConfig: () => ({ userAgent: "UA/1", dimensions: { width: 800, height: 600 } }),
    fetch: options.fetch,
    logger,
  });
  return { checkpoints, forks };
}

beforeEach(() => {
  vi.mocked(restoreInPlace)
    .mockReset()
    .mockResolvedValue({
      restoredTabs: [{ url: "https://a.test/cart", active: true }],
      failedTabs: [],
      warnings: [],
      cookieCount: 1,
      missingOrigins: [],
    });
});

describe("ForkService sequential", () => {
  it("creates N pending branches and runs them one at a time with branch-tagged lineages", async () => {
    const { checkpoints, forks } = setup();
    const cp = await checkpoints.capture({ kind: "manual", fast: false, label: "step 8" });
    const fork = await forks.createFork(SESSION, { checkpointId: cp.id, n: 3 });
    expect(fork).toMatchObject({ mode: "sequential", checkpointId: cp.id });
    expect(fork.branches.map((b) => [b.index, b.status])).toEqual([
      [0, "pending"],
      [1, "pending"],
      [2, "pending"],
    ]);

    const [b1, b2] = fork.branches;
    const started = await forks.startBranch(SESSION, b1.id);
    expect(started.branch.status).toBe("running");
    expect(started.report.checkpointId).toBe(cp.id);
    const onBranch = await checkpoints.capture({ kind: "auto", fast: true });
    expect(onBranch).toMatchObject({ parentId: cp.id, branchId: b1.id });

    await expect(forks.startBranch(SESSION, b2.id)).rejects.toMatchObject({
      code: "branch_running",
      statusCode: 409,
    });

    forks.finishBranch(SESSION, b1.id, "failed", "payment declined");
    await forks.startBranch(SESSION, b2.id);
    const done = forks.finishBranch(SESSION, b2.id, "success");
    expect(done.fork.branches.map((b) => b.status)).toEqual(["failed", "success", "pending"]);
    expect(forks.getFork(SESSION, fork.id).branches[0].note).toBe("payment declined");
    expect(forks.listForks(SESSION)).toHaveLength(1);
  });

  it("refuses to fork a dirty checkpoint unless forced", async () => {
    const { checkpoints, forks } = setup();
    checkpoints.recordSideEffect(
      {
        method: "POST",
        url: "https://a.test/pay",
        resourceType: "Document",
        at: "2026-01-01T00:00:00Z",
      },
      SESSION,
    );
    const dirty = await checkpoints.capture({ kind: "auto", fast: true });
    await expect(forks.createFork(SESSION, { checkpointId: dirty.id, n: 2 })).rejects.toMatchObject(
      {
        code: "checkpoint_dirty",
        details: { sideEffects: [expect.objectContaining({ url: "https://a.test/pay" })] },
      },
    );
    const forced = await forks.createFork(SESSION, { checkpointId: dirty.id, n: 2, force: true });
    expect(forced.branches).toHaveLength(2);
  });

  it("rejects out-of-range branch counts and unknown ids", async () => {
    const { checkpoints, forks } = setup();
    const cp = await checkpoints.capture({ kind: "manual", fast: false });
    await expect(forks.createFork(SESSION, { checkpointId: cp.id, n: 6 })).rejects.toMatchObject({
      code: "invalid_fork",
    });
    await expect(forks.createFork(SESSION, { checkpointId: "nope", n: 1 })).rejects.toMatchObject({
      code: "checkpoint_not_found",
    });
    expect(() => forks.getFork(SESSION, "nope")).toThrow(/not found/);
    await expect(forks.startBranch(SESSION, "nope")).rejects.toMatchObject({
      code: "branch_not_found",
    });
  });
});

describe("ForkService instances", () => {
  const A = "http://steel-a:3000";
  const B = "http://steel-b:3000";

  function fakeFetch(failFor?: string) {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      if (failFor && url.startsWith(failFor)) {
        return new Response("boom", { status: 500 });
      }
      if (url.endsWith("/v1/sessions")) {
        const host = new URL(url).host;
        return Response.json({
          id: `remote-${host}`,
          debugUrl: `http://${host}/v1/sessions/debug`,
          sessionViewerUrl: `http://${host}`,
          websocketUrl: `ws://${host}/`,
        });
      }
      return Response.json({ restoredTabs: [], failedTabs: [], warnings: [] });
    });
    return { impl: impl as unknown as typeof fetch, calls };
  }

  it("starts a session per instance with the checkpoint as context, then opens its tabs", async () => {
    const remote = fakeFetch();
    const { checkpoints, forks } = setup({ allowed: [A, B], fetch: remote.impl });
    const cp = await checkpoints.capture({ kind: "manual", fast: false });
    const fork = await forks.createFork(SESSION, { checkpointId: cp.id, n: 2, mode: "instances" });

    expect(fork.branches.map((b) => b.status)).toEqual(["running", "running"]);
    expect(fork.branches[0].instance).toMatchObject({
      baseUrl: A,
      sessionId: "remote-steel-a:3000",
      debugUrl: "http://steel-a:3000/v1/sessions/debug",
      websocketUrl: "ws://steel-a:3000/",
    });
    const create = remote.calls.find((c) => c.url === `${A}/v1/sessions`)!;
    expect(create.body).toMatchObject({
      userAgent: "UA/1",
      dimensions: { width: 800, height: 600 },
      sessionContext: {
        cookies: [expect.objectContaining({ name: "sid" })],
        // hostname-keyed live storage is re-keyed by origin so the remote injects it
        localStorage: { "https://a.test": { cart: "3" } },
      },
    });
    const open = remote.calls.find(
      (c) => c.url === `${A}/v1/sessions/remote-steel-a:3000/open-tabs`,
    )!;
    expect(open.body).toEqual({ tabs: cp.tabs });
  });

  it("marks a branch failed with the remote error and keeps the others", async () => {
    const remote = fakeFetch(B);
    const { checkpoints, forks } = setup({ allowed: [A, B], fetch: remote.impl });
    const cp = await checkpoints.capture({ kind: "manual", fast: false });
    const fork = await forks.createFork(SESSION, { checkpointId: cp.id, n: 2, mode: "instances" });
    expect(fork.branches.map((b) => b.status)).toEqual(["running", "failed"]);
    expect(fork.branches[1].instance?.error).toContain("returned 500");
  });

  it("only calls allowlisted instances", async () => {
    const remote = fakeFetch();
    const { checkpoints, forks } = setup({ allowed: [A], fetch: remote.impl });
    const cp = await checkpoints.capture({ kind: "manual", fast: false });
    await expect(
      forks.createFork(SESSION, {
        checkpointId: cp.id,
        n: 1,
        mode: "instances",
        instances: ["http://169.254.169.254"],
      }),
    ).rejects.toMatchObject({
      code: "fork_instance_not_allowed",
      details: { rejected: ["http://169.254.169.254"] },
    });
    await expect(
      forks.createFork(SESSION, { checkpointId: cp.id, n: 2, mode: "instances" }),
    ).rejects.toMatchObject({ code: "invalid_fork" });
    expect(remote.calls).toEqual([]);

    const none = setup({ fetch: remote.impl });
    const cp2 = await none.checkpoints.capture({ kind: "manual", fast: false });
    await expect(
      none.forks.createFork(SESSION, { checkpointId: cp2.id, n: 1, mode: "instances" }),
    ).rejects.toMatchObject({ code: "fork_instance_not_allowed" });
  });

  it("refuses to start instance branches in this browser", async () => {
    const { checkpoints, forks } = setup({ allowed: [A], fetch: fakeFetch().impl });
    const cp = await checkpoints.capture({ kind: "manual", fast: false });
    const fork = await forks.createFork(SESSION, { checkpointId: cp.id, n: 1, mode: "instances" });
    await expect(forks.startBranch(SESSION, fork.branches[0].id)).rejects.toMatchObject({
      code: "invalid_fork",
    });
  });
});

describe("instance allowlist parsing", () => {
  it("normalizes base URLs and rejects unsafe ones", () => {
    expect(normalizeBaseUrl("http://steel-a:3000/")).toBe("http://steel-a:3000");
    expect(normalizeBaseUrl("https://x.test/steel/")).toBe("https://x.test/steel");
    expect(normalizeBaseUrl("ftp://x.test")).toBeNull();
    expect(normalizeBaseUrl("http://user:pw@x.test")).toBeNull();
    expect(normalizeBaseUrl("http://x.test/?a=1")).toBeNull();
    expect(normalizeBaseUrl("not a url")).toBeNull();
    expect(parseInstanceAllowlist(" http://a:1/ , bogus, http://b:2")).toEqual([
      "http://a:1",
      "http://b:2",
    ]);
    expect(parseInstanceAllowlist(undefined)).toEqual([]);
  });
});
