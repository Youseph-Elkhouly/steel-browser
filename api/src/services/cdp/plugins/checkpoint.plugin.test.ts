import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import type { Page } from "puppeteer-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserEventType, EmitEvent } from "../../../types/enums.js";
import type { BrowserLauncherOptions } from "../../../types/browser.js";
import { CheckpointService, type CheckpointBrowser } from "../../checkpoints/checkpoint.service.js";
import { CheckpointStore } from "../../checkpoints/checkpoint.store.js";
import { parseIgnoreList } from "../../checkpoints/side-effects.js";
import type { BrowserEventUnion } from "../instrumentation/types.js";
import { CheckpointPlugin } from "./checkpoint.plugin.js";

const SESSION = "33333333-3333-4333-8333-333333333333";
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

const page = (url: string) => ({ url: () => url }) as unknown as Page;
const launch = (checkpoints?: BrowserLauncherOptions["checkpoints"]) =>
  ({ options: {}, checkpoints }) as BrowserLauncherOptions;

function request(method: string, url: string, resourceType: string): BrowserEventUnion {
  return {
    type: BrowserEventType.Request,
    timestamp: new Date().toISOString(),
    request: { method, url, resourceType },
  };
}

function setup() {
  const browser: CheckpointBrowser = {
    captureBrowserState: async () => ({ data: {}, partial: false, steps: "" }),
    getAllPages: async () => [],
    getPrimaryPage: async () => {
      throw new Error("no page");
    },
    getTrackedOrigins: () => [],
  };
  let sessionId = SESSION;
  const service = new CheckpointService(
    browser,
    { id: () => sessionId },
    new CheckpointStore({ maxPerSession: 50 }),
    logger,
  );
  const capture = vi.spyOn(service, "capture");
  const events = new EventEmitter();
  const onEvent = vi.fn();
  const plugin = new CheckpointPlugin({
    service,
    sessionId: () => sessionId,
    events: {
      on: (name, fn) => {
        events.on(name, fn);
        return undefined as never;
      },
      off: (name, fn) => {
        events.off(name, fn);
        return undefined as never;
      },
    },
    debounceMs: 2000,
    ignore: parseIgnoreList(undefined),
    onEvent,
  });
  const emit = (event: BrowserEventUnion) => events.emit(EmitEvent.Log, event, {});
  return {
    service,
    plugin,
    capture,
    emit,
    events,
    onEvent,
    setSession: (id: string) => (sessionId = id),
  };
}

describe("CheckpointPlugin auto capture", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("does nothing unless the session opted in", async () => {
    const { plugin, capture } = setup();
    plugin.onSessionStart(launch());
    await plugin.onPageNavigate(page("https://a.test/"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).not.toHaveBeenCalled();
  });

  it("debounces bursts of navigations into one fast auto checkpoint", async () => {
    const { plugin, capture } = setup();
    plugin.onSessionStart(launch({ auto: true }));
    await plugin.onPageNavigate(page("https://a.test/1"));
    await vi.advanceTimersByTimeAsync(1500);
    await plugin.onPageNavigate(page("https://a.test/2"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(capture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith({ kind: "auto", fast: true, label: "auto:navigate" });
  });

  it("ignores non-http navigations", async () => {
    const { plugin, capture } = setup();
    plugin.onSessionStart(launch({ auto: true }));
    await plugin.onPageNavigate(page("about:blank"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(capture).not.toHaveBeenCalled();
  });

  it("drops a pending capture when the session changes or is suspended", async () => {
    const { plugin, capture, setSession } = setup();
    plugin.onSessionStart(launch({ auto: true }));
    await plugin.onPageNavigate(page("https://a.test/"));
    setSession("44444444-4444-4444-8444-444444444444");
    await vi.advanceTimersByTimeAsync(3000);
    expect(capture).not.toHaveBeenCalled();

    const resume = plugin.suspend();
    await plugin.onPageNavigate(page("https://a.test/"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(capture).not.toHaveBeenCalled();
    resume();
    resume(); // idempotent
    await plugin.onPageNavigate(page("https://a.test/"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("captures a full checkpoint before session end only when onEnd is set", async () => {
    const { plugin, capture } = setup();
    plugin.onSessionStart(launch({ auto: true }));
    await plugin.onBeforeSessionEnd(launch({ auto: true }));
    expect(capture).not.toHaveBeenCalled();

    plugin.onSessionStart(launch({ onEnd: true }));
    await plugin.onBeforeSessionEnd(launch({ onEnd: true }));
    expect(capture).toHaveBeenCalledWith({ kind: "auto", fast: false, label: "auto:end" });
  });
});

describe("CheckpointPlugin side effects", () => {
  it("marks the next checkpoint dirty after a form POST", async () => {
    const { service, emit } = setup();
    emit(request("POST", "https://shop.test/order", "Document"));
    const cp = await service.capture({ kind: "auto", fast: true });
    expect(cp.dirty).toBe(true);
    expect(cp.sideEffectsSincePrev).toMatchObject([
      { method: "POST", url: "https://shop.test/order" },
    ]);
  });

  it("keeps the checkpoint clean for GETs and beacons", async () => {
    const { service, emit } = setup();
    emit(request("GET", "https://shop.test/cart", "Document"));
    emit(request("POST", "https://shop.test/beacon", "Ping"));
    emit(request("POST", "https://www.google-analytics.com/g/collect", "Fetch"));
    const cp = await service.capture({ kind: "auto", fast: true });
    expect(cp.dirty).toBe(false);
    expect(cp.sideEffectsSincePrev).toEqual([]);
  });

  it("clears the session's pending side effects when the session ends", async () => {
    const { plugin, service, emit } = setup();
    emit(request("POST", "https://shop.test/order", "Document"));
    expect(service.pendingSideEffects()).toHaveLength(1);
    await plugin.onSessionEnd();
    expect(service.pendingSideEffects()).toEqual([]);
  });

  it("skips the end capture and memory release while a restore has it suspended", async () => {
    const { plugin, service, capture, emit } = setup();
    plugin.onSessionStart(launch({ onEnd: true }));
    emit(request("POST", "https://shop.test/order", "Document"));
    const resume = plugin.suspend();
    await plugin.onBeforeSessionEnd(launch({ onEnd: true }));
    await plugin.onSessionEnd();
    expect(capture).not.toHaveBeenCalled();
    expect(service.pendingSideEffects()).toHaveLength(1);
    resume();
  });

  it("forwards every event to onEvent and stops after detach", () => {
    const { plugin, emit, onEvent, service } = setup();
    emit(request("GET", "https://a.test/", "Document"));
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "Request" }), SESSION);
    plugin.detach();
    emit(request("POST", "https://a.test/x", "XHR"));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(service.pendingSideEffects()).toEqual([]);
  });
});
