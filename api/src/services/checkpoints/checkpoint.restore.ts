import type { FastifyBaseLogger } from "fastify";
import type { Browser, CDPSession, Page, Protocol } from "puppeteer-core";
import type { CookieData, SessionData } from "../context/types.js";
import { groupSessionStorageByOrigin, handleFrameNavigated } from "../../utils/context.js";
import type { TabState } from "./types.js";

/** Path served locally (via Fetch interception) to get a document on an origin without contacting it. */
export const RESTORE_HELPER_PATH = "/__steel_checkpoint_restore__";
// The data: icon stops Chrome's browser-process favicon fetch, which page-level Fetch can't intercept.
const HELPER_HTML = Buffer.from(
  '<!doctype html><link rel="icon" href="data:,"><title>restore</title>',
).toString("base64");
const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;

/** The slice of CDPService restore needs. CDPService satisfies it structurally. */
export interface RestoreTarget {
  getBrowserInstance(): Browser | null;
  getPrimaryPage(): Promise<Page>;
  createPage(): Promise<Page>;
  getTrackedOrigins(): string[];
  getCookies(): Promise<Protocol.Network.Cookie[]>;
}

export interface OpenTabsResult {
  restoredTabs: Array<{ url: string; active: boolean }>;
  failedTabs: Array<{ url: string; error: string }>;
  warnings: string[];
}

export interface InPlaceResult extends OpenTabsResult {
  cookieCount: number;
  missingOrigins: string[];
}

/**
 * Storage captured from live pages is keyed by hostname ("example.com"), storage read from
 * disk by storage key ("https://example.com/"). Maps a key to the origins it belongs to,
 * using origins seen during the session; falls back to https.
 */
export function resolveStorageOrigins(key: string, knownOrigins: readonly string[]): string[] {
  if (/^https?:\/\//i.test(key)) {
    try {
      return [new URL(key).origin];
    } catch {
      return [];
    }
  }
  const matches = knownOrigins.filter((origin) => {
    try {
      return new URL(origin).hostname === key;
    } catch {
      return false;
    }
  });
  return matches.length ? [...new Set(matches)] : [`https://${key}`];
}

/** Re-keys localStorage/sessionStorage/IndexedDB by origin so injection can match `location.origin`. */
export function keyStorageByOrigin(
  state: SessionData,
  knownOrigins: readonly string[],
): SessionData {
  const rekey = <T>(record: Record<string, T> | undefined, merge: (a: T, b: T) => T) => {
    if (!record) return undefined;
    const out: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
      for (const origin of resolveStorageOrigins(key, knownOrigins)) {
        out[origin] = origin in out ? merge(out[origin], value) : value;
      }
    }
    return out;
  };
  return {
    cookies: state.cookies,
    localStorage: rekey(state.localStorage, (a, b) => ({ ...a, ...b })),
    sessionStorage: rekey(state.sessionStorage, (a, b) => ({ ...a, ...b })),
    indexedDB: rekey(state.indexedDB, (a, b) => [...a, ...b]),
  };
}

/** Converts captured cookies into `Storage.setCookies` params. */
export function toCookieParams(cookies: CookieData[]): Protocol.Network.CookieParam[] {
  return cookies.map((cookie) => {
    const { size: _size, session, expires, partitionKey, ...rest } = cookie;
    const param: Protocol.Network.CookieParam = { ...rest };
    // Session cookies come back with expires -1; passing it would set an already-expired cookie.
    if (!session && typeof expires === "number" && expires > 0) param.expires = expires;
    if (partitionKey) {
      param.partitionKey = partitionKey as unknown as Protocol.Network.CookiePartitionKey;
    }
    return param;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withSession<T>(page: Page, work: (session: CDPSession) => Promise<T>): Promise<T> {
  const session = await page.createCDPSession();
  try {
    return await work(session);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/**
 * Navigates tabs to the checkpoint's URLs in order: the first tab reuses `firstPage`,
 * the rest are new pages. sessionStorage is written by a one-shot new-document script
 * that is removed once the tab has loaded, so later navigations keep the site's own values.
 */
export async function openTabs(
  target: Pick<RestoreTarget, "createPage">,
  firstPage: Page,
  tabs: readonly TabState[],
  options: {
    sessionStorage?: Record<string, Record<string, string>>;
    navigationTimeoutMs?: number;
  } = {},
): Promise<OpenTabsResult> {
  const result: OpenTabsResult = { restoredTabs: [], failedTabs: [], warnings: [] };
  const timeout = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  let activePage: Page | undefined;

  for (const [index, tab] of tabs.entries()) {
    let page: Page;
    try {
      page = index === 0 ? firstPage : await target.createPage();
    } catch (error) {
      result.failedTabs.push({ url: tab.url, error: `could not open tab: ${errorMessage(error)}` });
      continue;
    }

    let origin: string | undefined;
    try {
      origin = new URL(tab.url).origin;
    } catch {
      result.failedTabs.push({ url: tab.url, error: "invalid URL" });
      continue;
    }

    const items = options.sessionStorage?.[origin];
    const script =
      items && Object.keys(items).length
        ? await page.evaluateOnNewDocument(
            (expectedOrigin: string, values: Record<string, string>) => {
              if (window.top !== window || location.origin !== expectedOrigin) return;
              for (const [key, value] of Object.entries(values)) {
                try {
                  sessionStorage.setItem(key, value);
                } catch {
                  // quota or access errors: leave the key unset
                }
              }
            },
            origin,
            items,
          )
        : undefined;

    try {
      try {
        await page.goto(tab.url, { waitUntil: "load", timeout });
      } catch (error) {
        // Slow subresources can keep "load" from firing; the tab is still usable if it got there.
        if (!isTimeout(error) || stripHash(page.url()) !== stripHash(tab.url)) throw error;
        result.warnings.push(`Tab ${index + 1} did not finish loading within ${timeout}ms.`);
      }
      const landed = page.url();
      if (stripHash(landed) !== stripHash(tab.url)) {
        result.warnings.push(
          `Tab ${index + 1} landed on ${landed} instead of ${
            tab.url
          }; a server-side redirect (for example an expired login) changed it.`,
        );
      }
      if (tab.scrollX || tab.scrollY) {
        await page
          .evaluate(
            (x: number, y: number) => window.scrollTo(x, y),
            tab.scrollX ?? 0,
            tab.scrollY ?? 0,
          )
          .catch(() => undefined);
      }
      result.restoredTabs.push({ url: tab.url, active: tab.active });
      if (tab.active) activePage = page;
    } catch (error) {
      result.failedTabs.push({ url: tab.url, error: errorMessage(error) });
    } finally {
      if (script) {
        await page.removeScriptToEvaluateOnNewDocument(script.identifier).catch(() => undefined);
      }
    }
  }

  if (activePage) await activePage.bringToFront().catch(() => undefined);
  return result;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === "TimeoutError";
}

function stripHash(url: string): string {
  const index = url.indexOf("#");
  return index === -1 ? url : url.slice(0, index);
}

/**
 * Writes localStorage and IndexedDB for each origin from a helper tab. The helper navigates to
 * `<origin>/__steel_checkpoint_restore__`, which is fulfilled locally by Fetch interception, so
 * the site never receives a request. Returns the origins that could not be written.
 */
async function writeOriginStorage(
  target: RestoreTarget,
  byOrigin: ReturnType<typeof groupSessionStorageByOrigin>,
  logger: FastifyBaseLogger,
  timeout: number,
): Promise<string[]> {
  const origins = [...byOrigin.entries()]
    .filter(([, v]) => Object.keys(v.localStorage ?? {}).length || v.indexedDB?.length)
    .map(([origin]) => origin);
  if (!origins.length) return [];

  const missing: string[] = [];
  const helper = await target.createPage();
  const session = await helper.createCDPSession();
  try {
    // Intercept everything the helper tab requests: its own document is served locally and
    // anything else (favicon, prefetches) is blocked, so the site sees no traffic from it.
    session.on("Fetch.requestPaused", (event: Protocol.Fetch.RequestPausedEvent) => {
      const reply = event.request.url.includes(RESTORE_HELPER_PATH)
        ? session.send("Fetch.fulfillRequest", {
            requestId: event.requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
            body: HELPER_HTML,
          })
        : session.send("Fetch.failRequest", {
            requestId: event.requestId,
            errorReason: "BlockedByClient",
          });
      void reply.catch(() => undefined);
    });
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });

    for (const origin of origins) {
      const storage = byOrigin.get(origin)!;
      try {
        await helper.goto(`${origin}${RESTORE_HELPER_PATH}`, {
          waitUntil: "domcontentloaded",
          timeout,
        });
        if (new URL(helper.url()).origin !== origin) throw new Error("helper did not reach origin");
        await helper.evaluate((values: Record<string, string>) => {
          localStorage.clear();
          for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
        }, storage.localStorage ?? {});
        if (storage.indexedDB?.length) {
          await handleFrameNavigated(helper.mainFrame(), new Map([[origin, storage]]), logger);
        }
      } catch (error) {
        logger.warn(
          { origin, err: errorMessage(error) },
          "[Checkpoints] Could not restore storage",
        );
        missing.push(origin);
      }
    }
  } finally {
    await session.send("Fetch.disable").catch(() => undefined);
    await session.detach().catch(() => undefined);
    await helper.close().catch(() => undefined);
  }
  return missing;
}

/**
 * Restores cookies, storage and tabs inside the running browser. The browser process,
 * fingerprint, proxy and any connected CDP clients are kept.
 */
export async function restoreInPlace(
  target: RestoreTarget,
  checkpoint: { state: SessionData; origins: string[]; tabs: TabState[] },
  logger: FastifyBaseLogger,
  options: { navigationTimeoutMs?: number } = {},
): Promise<InPlaceResult> {
  const browser = target.getBrowserInstance();
  if (!browser) throw new Error("Browser not running");
  const timeout = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  const primary = await target.getPrimaryPage();

  // 1. Close every other tab and park the primary one so no page script races the reset.
  for (const page of await browser.pages()) {
    if (page !== primary && !page.isClosed()) await page.close().catch(() => undefined);
  }
  await primary.goto("about:blank", { timeout }).catch(() => undefined);

  const known = [...new Set([...checkpoint.origins, ...target.getTrackedOrigins()])];
  const state = keyStorageByOrigin(checkpoint.state, known);
  const byOrigin = groupSessionStorageByOrigin(state);

  // 2. Clear site data for every origin we know of, then replace the cookie jar.
  const toClear = new Set([...known, ...byOrigin.keys()]);
  await withSession(primary, async (session) => {
    for (const origin of toClear) {
      await session
        .send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
        .catch((error) => logger.debug({ origin, err: errorMessage(error) }, "clear failed"));
    }
  });

  const browserSession = await browser.target().createCDPSession();
  try {
    await browserSession.send("Storage.clearCookies");
    if (checkpoint.state.cookies?.length) {
      await browserSession.send("Storage.setCookies", {
        cookies: toCookieParams(checkpoint.state.cookies),
      });
    }
  } finally {
    await browserSession.detach().catch(() => undefined);
  }

  // 3. localStorage + IndexedDB per origin, then tabs (with one-shot sessionStorage).
  const missingOrigins = await writeOriginStorage(target, byOrigin, logger, timeout);
  const tabs = await openTabs(target, primary, checkpoint.tabs, {
    sessionStorage: state.sessionStorage,
    navigationTimeoutMs: timeout,
  });

  // Count after tabs load: that is what the site actually sees.
  const cookieCount = (await target.getCookies()).length;
  return { ...tabs, cookieCount, missingOrigins };
}
