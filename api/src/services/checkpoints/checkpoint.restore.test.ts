import http from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyBaseLogger } from "fastify";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CookieData } from "../context/types.js";
import { extractStorageForPageWithTimeout } from "../../utils/context.js";
import { collectSessionDataWithReport, mergePageStorage } from "../cdp/utils/session-data.js";
import { CheckpointService } from "./checkpoint.service.js";
import { CheckpointStore } from "./checkpoint.store.js";
import {
  RESTORE_HELPER_PATH,
  keyStorageByOrigin,
  openTabs,
  resolveStorageOrigins,
  toCookieParams,
  type RestoreTarget,
} from "./checkpoint.restore.js";

describe("resolveStorageOrigins", () => {
  const known = ["http://127.0.0.1:4000", "https://shop.test", "http://shop.test:8080"];

  it("keeps keys that are already origins or storage keys", () => {
    expect(resolveStorageOrigins("https://a.test/", known)).toEqual(["https://a.test"]);
    expect(resolveStorageOrigins("http://127.0.0.1:4000", known)).toEqual([
      "http://127.0.0.1:4000",
    ]);
  });

  it("maps a hostname key to every known origin on that host", () => {
    expect(resolveStorageOrigins("shop.test", known)).toEqual([
      "https://shop.test",
      "http://shop.test:8080",
    ]);
  });

  it("falls back to https for unknown hosts", () => {
    expect(resolveStorageOrigins("unknown.test", known)).toEqual(["https://unknown.test"]);
  });
});

describe("keyStorageByOrigin", () => {
  it("re-keys hostname and storage-key entries by origin, merging duplicates", () => {
    const state = keyStorageByOrigin(
      {
        cookies: [{ name: "c", value: "v" }],
        localStorage: { "a.test": { k1: "page" }, "https://a.test/": { k2: "disk" } },
        sessionStorage: { "a.test": { s: "1" } },
        indexedDB: { "a.test": [{ id: 1, name: "db", data: [] }] },
      },
      ["https://a.test"],
    );
    expect(state.localStorage).toEqual({ "https://a.test": { k1: "page", k2: "disk" } });
    expect(state.sessionStorage).toEqual({ "https://a.test": { s: "1" } });
    expect(Object.keys(state.indexedDB ?? {})).toEqual(["https://a.test"]);
    expect(state.cookies).toHaveLength(1);
  });
});

describe("toCookieParams", () => {
  it("drops read-only fields and the -1 expiry of session cookies", () => {
    const cookies: CookieData[] = [
      { name: "s", value: "1", domain: "a.test", size: 2, session: true, expires: -1 },
      { name: "p", value: "2", domain: "a.test", session: false, expires: 1_900_000_000 },
    ];
    expect(toCookieParams(cookies)).toEqual([
      { name: "s", value: "1", domain: "a.test" },
      { name: "p", value: "2", domain: "a.test", expires: 1_900_000_000 },
    ]);
  });
});

describe("openTabs", () => {
  function fakeTab(behavior: { landOn?: string; fail?: Error } = {}) {
    let current = "about:blank";
    const page = {
      url: () => current,
      goto: vi.fn(async (url: string) => {
        current = behavior.landOn ?? url;
        if (behavior.fail) throw behavior.fail;
      }),
      evaluate: vi.fn(async () => undefined),
      evaluateOnNewDocument: vi.fn(async () => ({ identifier: "script-1" })),
      removeScriptToEvaluateOnNewDocument: vi.fn(async () => undefined),
      bringToFront: vi.fn(async () => undefined),
    };
    return page as typeof page & Page;
  }

  it("reuses the first page, opens the rest in order and focuses the active tab", async () => {
    const first = fakeTab();
    const second = fakeTab();
    const result = await openTabs({ createPage: async () => second }, first, [
      { url: "https://a.test/1", active: false, scrollY: 300 },
      { url: "https://a.test/2", active: true },
    ]);
    expect(result).toEqual({
      restoredTabs: [
        { url: "https://a.test/1", active: false },
        { url: "https://a.test/2", active: true },
      ],
      failedTabs: [],
      warnings: [],
    });
    expect(first.evaluate).toHaveBeenCalledOnce(); // scroll restore
    expect(second.bringToFront).toHaveBeenCalledOnce();
    expect(first.bringToFront).not.toHaveBeenCalled();
  });

  it("installs sessionStorage only for the tab's origin and removes the script afterwards", async () => {
    const page = fakeTab();
    await openTabs(
      { createPage: async () => page },
      page,
      [{ url: "https://a.test/", active: true }],
      {
        sessionStorage: { "https://a.test": { step: "2" }, "https://b.test": { other: "1" } },
      },
    );
    expect(page.evaluateOnNewDocument).toHaveBeenCalledWith(
      expect.any(Function),
      "https://a.test",
      { step: "2" },
    );
    expect(page.removeScriptToEvaluateOnNewDocument).toHaveBeenCalledWith("script-1");
  });

  it("warns when a tab is redirected elsewhere", async () => {
    const page = fakeTab({ landOn: "https://a.test/login" });
    const result = await openTabs({ createPage: async () => page }, page, [
      { url: "https://a.test/account", active: true },
    ]);
    expect(result.restoredTabs).toHaveLength(1);
    expect(result.warnings[0]).toContain("landed on https://a.test/login");
  });

  it("keeps a tab that reached its URL but timed out waiting for load", async () => {
    const timeout = Object.assign(new Error("Navigation timeout"), { name: "TimeoutError" });
    const page = fakeTab({ fail: timeout });
    const result = await openTabs(
      { createPage: async () => page },
      page,
      [{ url: "https://slow.test/", active: true }],
      { navigationTimeoutMs: 50 },
    );
    expect(result.restoredTabs).toEqual([{ url: "https://slow.test/", active: true }]);
    expect(result.warnings).toEqual(["Tab 1 did not finish loading within 50ms."]);
  });

  it("reports tabs that fail to load", async () => {
    const page = fakeTab({
      landOn: "chrome-error://chromewebdata/",
      fail: new Error("net::ERR_CONNECTION_REFUSED"),
    });
    const result = await openTabs({ createPage: async () => page }, page, [
      { url: "https://down.test/", active: true },
    ]);
    expect(result.restoredTabs).toEqual([]);
    expect(result.failedTabs).toEqual([
      { url: "https://down.test/", error: "net::ERR_CONNECTION_REFUSED" },
    ]);
  });
});

const chrome = process.env.CHROME_EXECUTABLE_PATH;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  child: () => logger,
} as unknown as FastifyBaseLogger;

/** Real-browser adapter built from the same helpers CDPService uses. */
function adapter(browser: Browser, primary: Page) {
  const origins = new Set<string>();
  const target: RestoreTarget = {
    getBrowserInstance: () => browser,
    getPrimaryPage: async () => primary,
    createPage: () => browser.newPage(),
    getTrackedOrigins: () => [...origins],
    getCookies: async () => {
      const session = await browser.target().createCDPSession();
      try {
        return (await session.send("Storage.getCookies")).cookies;
      } finally {
        await session.detach();
      }
    },
  };
  return {
    origins,
    target,
    checkpointBrowser: {
      getAllPages: () => browser.pages(),
      getPrimaryPage: async () => primary,
      getTrackedOrigins: () => [...origins],
      captureBrowserState: ({ timeoutMs }: { includeDisk: boolean; timeoutMs: number }) =>
        collectSessionDataWithReport(
          {
            cookies: target.getCookies as () => Promise<CookieData[]>,
            pages: async () =>
              mergePageStorage(
                await Promise.all(
                  (await browser.pages())
                    .filter((page) => page.url().startsWith("http"))
                    .map((page) => extractStorageForPageWithTimeout(page, logger)),
                ),
              ),
          },
          timeoutMs,
        ),
    },
  };
}

describe.skipIf(!chrome)("in-place restore against a real browser", () => {
  let browser: Browser;
  let server: http.Server;
  let base: string;
  const requests: string[] = [];
  const helperReferred: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.headers.referer?.includes(RESTORE_HELPER_PATH)) helperReferred.push(req.url ?? "");
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><body style="height:5000px">page ${req.url}</body>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: ["--no-sandbox"],
    });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  it("restores cookies, local/session storage, tabs, scroll and the active tab", async () => {
    const primary = (await browser.pages())[0];
    const { target, checkpointBrowser, origins } = adapter(browser, primary);
    origins.add(base);
    const service = new CheckpointService(
      checkpointBrowser,
      { id: () => "e2e-session" },
      new CheckpointStore({ maxPerSession: 10 }),
      logger,
      { restoreTarget: target },
    );

    await primary.goto(`${base}/one`);
    await primary.evaluate(() => {
      document.cookie = "sid=original; path=/";
      localStorage.setItem("cart", "3");
      sessionStorage.setItem("step", "2");
      window.scrollTo(0, 900);
    });
    const second = await browser.newPage();
    await second.goto(`${base}/two`);
    await second.bringToFront();

    const checkpoint = await service.capture({ kind: "manual", fast: true });
    expect(checkpoint.tabs.map((t) => new URL(t.url).pathname)).toEqual(["/one", "/two"]);

    // Diverge: new values, a third tab, and a new cookie.
    await primary.evaluate(() => {
      document.cookie = "sid=changed; path=/";
      document.cookie = "extra=1; path=/";
      localStorage.setItem("cart", "99");
      localStorage.setItem("added", "x");
      sessionStorage.setItem("step", "9");
    });
    await primary.goto(`${base}/elsewhere`);
    await (await browser.newPage()).goto(`${base}/three`);

    // Let favicon fetches for the diverged tabs settle before counting restore traffic.
    await new Promise((resolve) => setTimeout(resolve, 500));
    requests.length = 0;
    const report = await service.restore("e2e-session", checkpoint.id);

    expect(report.failedTabs).toEqual([]);
    expect(report.restoredTabs.map((t) => new URL(t.url).pathname)).toEqual(["/one", "/two"]);
    expect(report.cookieDelta).toBe(0);
    expect(report.missingOrigins).toEqual([]);

    const pages = (await browser.pages()).filter((p) => p.url().startsWith("http"));
    expect(pages.map((p) => new URL(p.url()).pathname)).toEqual(["/one", "/two"]);
    const [one] = pages;
    expect(
      await one.evaluate(() => ({
        cookie: document.cookie,
        cart: localStorage.getItem("cart"),
        added: localStorage.getItem("added"),
        step: sessionStorage.getItem("step"),
        scrollY: window.scrollY,
      })),
    ).toEqual({ cookie: "sid=original", cart: "3", added: null, step: "2", scrollY: 900 });

    // The storage helper is served locally and fetches nothing itself, so the site only saw
    // the two tab loads (and their favicons).
    expect(requests.filter((r) => r !== "GET /favicon.ico")).toEqual(["GET /one", "GET /two"]);
    expect(helperReferred).toEqual([]);
    expect(requests.some((r) => r.includes(RESTORE_HELPER_PATH))).toBe(false);

    // The one-shot sessionStorage script is gone: the site's own writes survive reloads.
    await one.evaluate(() => sessionStorage.setItem("step", "5"));
    await one.reload();
    expect(await one.evaluate(() => sessionStorage.getItem("step"))).toBe("5");
  }, 60_000);
});
