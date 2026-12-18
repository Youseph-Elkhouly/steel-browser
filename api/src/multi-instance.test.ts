import http from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { apiJson, startApiInstance, type ApiInstance } from "./test-utils/api-instance.js";

const chrome = process.env.CHROME_EXECUTABLE_PATH;
const BASE_PORT = Number(process.env.MULTI_INSTANCE_BASE_PORT ?? 3101);

/** Two API processes on one machine, each with Chrome on a port Chrome picked (CHROME_DEBUG_PORT=0). */
describe.skipIf(!chrome)("two API instances on one machine", () => {
  let fixture: http.Server;
  let fixtureUrl: string;
  let a: ApiInstance;
  let b: ApiInstance;

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixture");
      const who = url.searchParams.get("who");
      if (!who) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html", "set-cookie": `who=${who}; Path=/` });
      res.end(`<!doctype html><title>${who}</title><p>${who}</p>`);
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    [a, b] = await Promise.all([startApiInstance(BASE_PORT), startApiInstance(BASE_PORT + 1)]);
  }, 120_000);

  afterAll(async () => {
    await Promise.all([a?.stop(), b?.stop()]);
    await new Promise((resolve) => fixture?.close(resolve));
  }, 60_000);

  it("runs a session on each at the same time without sharing cookies", async () => {
    const [sessionA, sessionB] = await Promise.all(
      [a, b].map((instance) =>
        apiJson<{ id: string; websocketUrl: string }>(instance.baseUrl, "/v1/sessions", {
          body: {},
        }),
      ),
    );
    // The public websocket URL is the API's own port, never Chrome's raw debugging port.
    expect(sessionA.websocketUrl).toBe(`ws://127.0.0.1:${BASE_PORT}/`);
    expect(sessionB.websocketUrl).toBe(`ws://127.0.0.1:${BASE_PORT + 1}/`);

    const browsers: Browser[] = await Promise.all(
      [sessionA, sessionB].map((s) => puppeteer.connect({ browserWSEndpoint: s.websocketUrl })),
    );
    try {
      const titles = await Promise.all(
        browsers.map(async (browser, i) => {
          const page = (await browser.pages())[0] ?? (await browser.newPage());
          await page.goto(`${fixtureUrl}/?who=${i === 0 ? "a" : "b"}`);
          return page.title();
        }),
      );
      expect(titles).toEqual(["a", "b"]);

      const [cookiesA, cookiesB] = await Promise.all(
        browsers.map(async (browser) => {
          const cdp = await browser.target().createCDPSession();
          const { cookies } = await cdp.send("Storage.getCookies");
          await cdp.detach();
          return cookies.map((c) => `${c.name}=${c.value}`);
        }),
      );
      expect(cookiesA).toEqual(["who=a"]);
      expect(cookiesB).toEqual(["who=b"]);

      // Two separate Chrome processes.
      const pids = await Promise.all(
        browsers.map(async (browser) => {
          const cdp = await browser.target().createCDPSession();
          const info = (await cdp.send("SystemInfo.getProcessInfo")) as {
            processInfo: Array<{ type: string; id: number }>;
          };
          await cdp.detach();
          return info.processInfo.find((p) => p.type === "browser")?.id;
        }),
      );
      expect(pids[0]).toBeTruthy();
      expect(pids[0]).not.toBe(pids[1]);
    } finally {
      await Promise.all(browsers.map((browser) => browser.disconnect()));
    }
  });

  it("serves DevTools page websockets through the API port", async () => {
    const page = await fetch(`${a.baseUrl}/v1/devtools/inspector.html`, { redirect: "manual" });
    const location = page.headers.get("location") ?? "";
    expect(location).toContain(`ws=//127.0.0.1:${BASE_PORT}/devtools/page/`);
    const pageId = /devtools\/page\/([A-Za-z0-9]+)/.exec(location)![1];

    const socket = new WebSocket(`ws://127.0.0.1:${BASE_PORT}/devtools/page/${pageId}`, {
      origin: "http://evil.example",
    });
    const reply = await new Promise<any>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("open", () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression: "1 + 1", returnByValue: true },
          }),
        ),
      );
      socket.on("message", (data) => {
        const message = JSON.parse(String(data));
        if (message.id === 1) resolve(message);
      });
    });
    socket.close();
    expect(reply.result.result.value).toBe(2);
  });
});
