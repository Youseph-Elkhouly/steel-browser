import type { FastifyBaseLogger } from "fastify";
import type { Page } from "puppeteer-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CheckpointError,
  CheckpointService,
  FAST_CAPTURE_TIMEOUT_MS,
  pickActive,
  type CheckpointBrowser,
} from "./checkpoint.service.js";
import { restoreInPlace, openTabs } from "./checkpoint.restore.js";
import { CheckpointStore } from "./checkpoint.store.js";
import type { SessionDataReport } from "../cdp/utils/session-data.js";
import type { SideEffect } from "./types.js";

vi.mock("./checkpoint.restore.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./checkpoint.restore.js")>()),
  restoreInPlace: vi.fn(),
  openTabs: vi.fn(),
}));

const SESSION = "22222222-2222-4222-8222-222222222222";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

type Probe = {
  title: string;
  scrollX: number;
  scrollY: number;
  focused: boolean;
  visible: boolean;
};

function fakePage(url: string, probe?: Partial<Probe> | "hang"): Page {
  return {
    url: () => url,
    isClosed: () => false,
    evaluate: vi.fn(() =>
      probe === "hang"
        ? new Promise(() => {})
        : Promise.resolve({
            title: "t",
            scrollX: 0,
            scrollY: 0,
            focused: false,
            visible: true,
            ...probe,
          }),
    ),
  } as unknown as Page;
}

function setup(
  pages: Page[],
  options: {
    partial?: boolean;
    captureFails?: boolean;
    service?: ConstructorParameters<typeof CheckpointService>[4];
  } = {},
) {
  const captureBrowserState = vi.fn(async (): Promise<SessionDataReport> => {
    if (options.captureFails) throw new Error("boom");
    return {
      data: { cookies: [{ name: "sid", value: "1", domain: "a.test" }] },
      partial: options.partial ?? false,
      steps: "",
    };
  });
  const browser: CheckpointBrowser = {
    captureBrowserState,
    getAllPages: async () => pages,
    getPrimaryPage: async () => pages[0],
    getTrackedOrigins: () => ["https://tracked.test"],
  };
  const store = new CheckpointStore({ maxPerSession: 50 });
  const service = new CheckpointService(
    browser,
    { id: () => SESSION },
    store,
    logger,
    options.service,
  );
  return { service, store, captureBrowserState };
}

const effect = (url: string): SideEffect => ({
  method: "POST",
  url,
  resourceType: "Document",
  at: new Date().toISOString(),
});

describe("CheckpointService.capture", () => {
  it("fast capture skips the disk read and uses the short timeout", async () => {
    const { service, captureBrowserState } = setup([fakePage("https://a.test/")]);
    await service.capture({ kind: "auto", fast: true, label: "auto:navigate" });
    expect(captureBrowserState).toHaveBeenCalledWith({
      includeDisk: false,
      timeoutMs: FAST_CAPTURE_TIMEOUT_MS,
    });
  });

  it("full capture includes the disk read", async () => {
    const { service, captureBrowserState } = setup([fakePage("https://a.test/")]);
    await service.capture({ kind: "manual", fast: false });
    expect(captureBrowserState).toHaveBeenCalledWith(
      expect.objectContaining({ includeDisk: true }),
    );
  });

  it("records http tabs with title, scroll and the active tab, skipping other schemes", async () => {
    const { service } = setup([
      fakePage("https://a.test/one", { scrollY: 120, title: "One" }),
      fakePage("chrome://newtab/"),
      fakePage("https://b.test/two", { focused: true }),
    ]);
    const cp = await service.capture({ kind: "manual", fast: false });
    expect(cp.tabs).toEqual([
      { url: "https://a.test/one", title: "One", active: false, scrollX: 0, scrollY: 120 },
      { url: "https://b.test/two", title: "t", active: true, scrollX: 0, scrollY: 0 },
    ]);
    expect(cp.origins).toEqual(["https://a.test", "https://b.test", "https://tracked.test"]);
    expect(cp.seq).toBe(1);
    expect(cp.partial).toBe(false);
    expect(cp.captureMs).toBeGreaterThanOrEqual(0);
  });

  it("marks the checkpoint partial when a source is incomplete or capture fails", async () => {
    const partial = setup([fakePage("https://a.test/")], { partial: true });
    expect((await partial.service.capture({ kind: "auto", fast: true })).partial).toBe(true);

    const failing = setup([fakePage("https://a.test/")], { captureFails: true });
    const cp = await failing.service.capture({ kind: "auto", fast: true });
    expect(cp.partial).toBe(true);
    expect(cp.state).toEqual({});
  });

  it("keeps a tab whose probe hangs, without title or scroll", async () => {
    const { service } = setup([fakePage("https://slow.test/", "hang")]);
    const cp = await service.capture({ kind: "auto", fast: true });
    expect(cp.tabs).toEqual([
      {
        url: "https://slow.test/",
        title: undefined,
        active: true,
        scrollX: undefined,
        scrollY: undefined,
      },
    ]);
  }, 10_000);

  it("absorbs pending side effects and keeps the lineage dirty afterwards", async () => {
    const { service } = setup([fakePage("https://a.test/")]);
    const clean = await service.capture({ kind: "auto", fast: true });
    expect(clean.dirty).toBe(false);

    service.recordSideEffect(effect("https://a.test/submit"), SESSION);
    expect(service.pendingSideEffects()).toHaveLength(1);
    const dirty = await service.capture({ kind: "auto", fast: true });
    expect(dirty.dirty).toBe(true);
    expect(dirty.sideEffectsSincePrev.map((s) => s.url)).toEqual(["https://a.test/submit"]);
    expect(service.pendingSideEffects()).toHaveLength(0);

    const after = await service.capture({ kind: "auto", fast: true });
    expect(after.dirty).toBe(true);
    expect(after.sideEffectsSincePrev).toEqual([]);
  });

  it("starts a new lineage after resetLineage", async () => {
    const { service } = setup([fakePage("https://a.test/")]);
    const root = await service.capture({ kind: "manual", fast: false });
    service.recordSideEffect(effect("https://a.test/pay"), SESSION);
    await service.capture({ kind: "auto", fast: true });

    service.resetLineage(root);
    const next = await service.capture({ kind: "auto", fast: true });
    expect(next.parentId).toBe(root.id);
    expect(next.dirty).toBe(false);
  });

  it("serializes concurrent captures into increasing seq numbers", async () => {
    const { service } = setup([fakePage("https://a.test/")]);
    const results = await Promise.all(
      [1, 2, 3].map(() => service.capture({ kind: "auto", fast: true })),
    );
    expect(results.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it("lists metadata and gets full checkpoints", async () => {
    const { service } = setup([fakePage("https://a.test/")]);
    const cp = await service.capture({ kind: "manual", fast: false, label: "x" });
    expect(service.list(SESSION)[0]).toMatchObject({ id: cp.id, label: "x", cookieCount: 1 });
    expect(service.get(SESSION, cp.id).state.cookies).toHaveLength(1);
  });

  it("throws checkpoint_not_found for unknown ids", () => {
    const { service } = setup([]);
    try {
      service.get(SESSION, "missing");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CheckpointError);
      expect((error as CheckpointError).code).toBe("checkpoint_not_found");
      expect((error as CheckpointError).statusCode).toBe(404);
    }
  });
});

describe("pickActive", () => {
  const tab = (o: Partial<{ focused: boolean; visible: boolean; primary: boolean }>) => ({
    focused: false,
    visible: false,
    primary: false,
    ...o,
  });

  it("prefers the single focused tab", () => {
    expect(pickActive([tab({ visible: true }), tab({ focused: true, visible: true })])).toBe(1);
  });

  it("falls back to the single visible tab, then the primary page, then the first", () => {
    expect(pickActive([tab({}), tab({ visible: true })])).toBe(1);
    expect(pickActive([tab({ visible: true }), tab({ visible: true, primary: true })])).toBe(1);
    expect(pickActive([tab({}), tab({})])).toBe(0);
    expect(pickActive([])).toBe(-1);
  });
});

describe("CheckpointService.restore", () => {
  const restoreTarget = {
    getBrowserInstance: () => null,
    getPrimaryPage: async () => fakePage("about:blank"),
    createPage: async () => fakePage("about:blank"),
    getTrackedOrigins: () => [],
    getCookies: async () => [{ name: "sid" }, { name: "new" }],
  } as unknown as import("./checkpoint.restore.js").RestoreTarget;

  beforeEach(() => {
    vi.mocked(restoreInPlace)
      .mockReset()
      .mockResolvedValue({
        restoredTabs: [{ url: "https://a.test/", active: true }],
        failedTabs: [],
        warnings: [],
        cookieCount: 1,
        missingOrigins: [],
      });
    vi.mocked(openTabs)
      .mockReset()
      .mockResolvedValue({
        restoredTabs: [{ url: "https://a.test/", active: true }],
        failedTabs: [],
        warnings: [],
      });
  });

  async function dirtyHistory() {
    const ctx = setup([fakePage("https://a.test/")], { service: { restoreTarget } });
    const clean = await ctx.service.capture({ kind: "manual", fast: false, label: "clean" });
    ctx.service.recordSideEffect(effect("https://a.test/pay"), SESSION);
    const dirty = await ctx.service.capture({ kind: "auto", fast: true });
    return { ...ctx, clean, dirty };
  }

  it("refuses a dirty checkpoint with 409 checkpoint_dirty listing the side effects", async () => {
    const { service, dirty } = await dirtyHistory();
    const error = await service.restore(SESSION, dirty.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CheckpointError);
    expect(error).toMatchObject({
      code: "checkpoint_dirty",
      statusCode: 409,
      message: "Restoring browser state will not undo these requests on the site's servers.",
      details: {
        checkpointId: dirty.id,
        sideEffects: [expect.objectContaining({ url: "https://a.test/pay" })],
      },
    });
    expect(restoreInPlace).not.toHaveBeenCalled();
  });

  it("restores a dirty checkpoint with force and warns about it", async () => {
    const { service, dirty } = await dirtyHistory();
    const report = await service.restore(SESSION, dirty.id, { force: true });
    expect(restoreInPlace).toHaveBeenCalledOnce();
    expect(report.warnings.join(" ")).toContain("Forced restore of a dirty checkpoint");
  });

  it("reports requests sent after a clean checkpoint as not undone and resets the lineage", async () => {
    const { service, clean } = await dirtyHistory();
    const report = await service.restore(SESSION, clean.id);
    expect(report).toMatchObject({
      checkpointId: clean.id,
      strategy: "in-place",
      restoredTabs: [{ url: "https://a.test/", active: true }],
      failedTabs: [],
      cookieDelta: 0,
      missingOrigins: [],
      sideEffectsNotUndone: [expect.objectContaining({ url: "https://a.test/pay" })],
    });
    expect(report.warnings.join(" ")).toContain("already reached the site");

    const next = await service.capture({ kind: "auto", fast: true });
    expect(next).toMatchObject({ parentId: clean.id, dirty: false });
  });

  it("keeps side effects sent while the restore ran in the new lineage", async () => {
    const { service, clean } = await dirtyHistory();
    vi.mocked(restoreInPlace).mockImplementationOnce(async () => {
      service.recordSideEffect(effect("https://a.test/on-load"), SESSION);
      return {
        restoredTabs: [],
        failedTabs: [],
        warnings: [],
        cookieCount: 1,
        missingOrigins: [],
      };
    });
    await service.restore(SESSION, clean.id);
    expect(service.pendingSideEffects().map((e) => e.url)).toEqual(["https://a.test/on-load"]);
    const next = await service.capture({ kind: "auto", fast: true });
    expect(next).toMatchObject({ parentId: clean.id, dirty: true });
  });

  it("warns when the checkpoint is stale or partial", async () => {
    const ctx = setup([fakePage("https://a.test/")], {
      partial: true,
      service: { restoreTarget, staleMs: 60_000, now: () => Date.now() + 10 * 60_000 },
    });
    const cp = await ctx.service.capture({ kind: "manual", fast: false });
    const report = await ctx.service.restore(SESSION, cp.id);
    expect(report.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("minutes old"),
        expect.stringContaining("capture was partial"),
      ]),
    );
  });

  it("suspends auto capture for the duration of the restore", async () => {
    const ctx = setup([fakePage("https://a.test/")], { service: { restoreTarget } });
    const resume = vi.fn();
    const suspend = vi.fn(() => resume);
    ctx.service.setAutoCaptureSuspender(suspend);
    const cp = await ctx.service.capture({ kind: "manual", fast: false });
    vi.mocked(restoreInPlace).mockImplementationOnce(async () => {
      expect(suspend).toHaveBeenCalledOnce();
      expect(resume).not.toHaveBeenCalled();
      throw new Error("navigation exploded");
    });
    const error = await ctx.service.restore(SESSION, cp.id).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "restore_failed", statusCode: 500 });
    expect((error as Error).message).toContain("navigation exploded");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("rejects restoring into a session that is not live here", async () => {
    const ctx = setup([fakePage("https://a.test/")], { service: { restoreTarget } });
    const cp = await ctx.service.capture({ kind: "manual", fast: false });
    ctx.store.add({ ...cp, id: "other-cp", sessionId: "other-session", seq: 1 });
    await expect(ctx.service.restore("other-session", "other-cp")).rejects.toMatchObject({
      code: "session_mismatch",
      statusCode: 409,
    });
  });

  it("relaunches with origin-keyed storage, then opens the tabs", async () => {
    const relaunch = vi.fn(async () => undefined);
    const ctx = setup([fakePage("https://a.test/")], { service: { restoreTarget, relaunch } });
    ctx.captureBrowserState.mockResolvedValueOnce({
      data: {
        cookies: [{ name: "sid", value: "1", domain: "a.test" }],
        localStorage: { "a.test": { k: "v" } },
      },
      partial: false,
      steps: "",
    });
    const cp = await ctx.service.capture({ kind: "manual", fast: false });
    const report = await ctx.service.restore(SESSION, cp.id, { strategy: "relaunch" });
    expect(relaunch).toHaveBeenCalledWith(
      expect.objectContaining({ localStorage: { "https://a.test": { k: "v" } } }),
    );
    expect(openTabs).toHaveBeenCalledOnce();
    expect(restoreInPlace).not.toHaveBeenCalled();
    expect(report).toMatchObject({ strategy: "relaunch", cookieDelta: 1 });
  });

  it("fails with restore_failed when no restore target is configured", async () => {
    const ctx = setup([fakePage("https://a.test/")]);
    const cp = await ctx.service.capture({ kind: "manual", fast: false });
    await expect(ctx.service.restore(SESSION, cp.id)).rejects.toMatchObject({
      code: "restore_failed",
    });
  });
});
