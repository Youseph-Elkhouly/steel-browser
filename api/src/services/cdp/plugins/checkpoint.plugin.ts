import type { Page } from "puppeteer-core";
import { BrowserEventType, EmitEvent } from "../../../types/enums.js";
import type { CheckpointLaunchOptions } from "../../../types/browser.js";
import type { CheckpointService } from "../../checkpoints/checkpoint.service.js";
import { classifySideEffect } from "../../checkpoints/side-effects.js";
import type { BrowserEventUnion } from "../instrumentation/types.js";
import type { BrowserLogger } from "../instrumentation/browser-logger.js";
import { BasePlugin, type BrowserLauncherOptions, ShutdownReason } from "./core/base-plugin.js";

export interface CheckpointPluginOptions {
  service: CheckpointService;
  sessionId: () => string;
  /** Instrumentation logger to observe requests from every page target. */
  events: Pick<BrowserLogger, "on" | "off">;
  debounceMs: number;
  ignore: readonly string[];
  /** Max side effects buffered between checkpoints; later ones are dropped (the next checkpoint is still dirty). */
  maxPending?: number;
  /** Extra listeners fed the same event stream (e.g. the run recorder). */
  onEvent?: (event: BrowserEventUnion, sessionId: string) => void;
}

const DEFAULT_MAX_PENDING = 500;

/**
 * Auto-captures a fast checkpoint after top-level navigations (debounced) and
 * tracks requests that may have changed server state.
 *
 * Side effects are observed via the instrumentation logger rather than
 * `onTargetSession`, which only fires for dedicated workers: every page target
 * already has Network enabled and its requests recorded there.
 */
export class CheckpointPlugin extends BasePlugin {
  private config: CheckpointLaunchOptions = {};
  private timer: NodeJS.Timeout | undefined;
  private suspended = 0;
  private readonly listener = (event: BrowserEventUnion) => this.handleEvent(event);

  constructor(private readonly opts: CheckpointPluginOptions) {
    super({ name: "checkpoints" });
    opts.events.on?.(EmitEvent.Log, this.listener);
  }

  public get autoEnabled(): boolean {
    return this.config.auto === true;
  }

  /** Pauses auto capture, e.g. while a restore drives navigations. Returns a resume function. */
  public suspend(): () => void {
    this.suspended++;
    this.cancelPending();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.suspended--;
    };
  }

  public detach(): void {
    this.cancelPending();
    this.opts.events.off?.(EmitEvent.Log, this.listener);
  }

  public override onSessionStart(config: BrowserLauncherOptions): void {
    this.config = config.checkpoints ?? {};
    this.cancelPending();
  }

  public override async onPageNavigate(page: Page): Promise<void> {
    if (!this.autoEnabled || this.suspended > 0) return;
    let url: string;
    try {
      url = page.url();
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(url)) return;
    this.schedule();
  }

  public override async onBeforeSessionEnd(_config?: BrowserLauncherOptions): Promise<void> {
    this.cancelPending();
    // While a restore is relaunching the browser, a failed launch ends the session from inside
    // the restore; capturing here would wait on the restore and deadlock.
    if (this.config.onEnd !== true || this.suspended > 0) return;
    await this.opts.service
      .capture({ kind: "auto", fast: false, label: "auto:end" })
      .catch(() => undefined);
  }

  public override async onShutdown(_reason: ShutdownReason): Promise<void> {
    this.cancelPending();
  }

  public override async onSessionEnd(): Promise<void> {
    this.cancelPending();
    this.config = {};
    // Runs before SessionService swaps in the next session id. Skipped during a restore,
    // which ends and restarts the same session.
    if (this.suspended === 0) this.opts.service.releaseSession(this.opts.sessionId());
  }

  private schedule(): void {
    this.cancelPending();
    const sessionId = this.opts.sessionId();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.suspended > 0 || !this.autoEnabled || this.opts.sessionId() !== sessionId) return;
      void this.opts.service
        .capture({ kind: "auto", fast: true, label: "auto:navigate" })
        .catch(() => undefined);
    }, this.opts.debounceMs);
    this.timer.unref?.();
  }

  private cancelPending(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private handleEvent(event: BrowserEventUnion): void {
    const sessionId = this.opts.sessionId();
    this.opts.onEvent?.(event, sessionId);
    if (event.type !== BrowserEventType.Request) return;

    const sideEffect = classifySideEffect(
      {
        method: event.request.method,
        url: event.request.url,
        resourceType: event.request.resourceType,
      },
      this.opts.ignore,
      new Date(event.timestamp),
    );
    if (!sideEffect) return;

    const pending = this.opts.service.pendingSideEffects(sessionId).length;
    if (pending >= (this.opts.maxPending ?? DEFAULT_MAX_PENDING)) return;
    this.opts.service.recordSideEffect(sideEffect, sessionId);
  }
}
