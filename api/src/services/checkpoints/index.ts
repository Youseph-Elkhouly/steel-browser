import type { FastifyInstance } from "fastify";
import os from "os";
import path from "path";
import { env } from "../../env.js";
import { CheckpointPlugin } from "../cdp/plugins/checkpoint.plugin.js";
import { CheckpointService } from "./checkpoint.service.js";
import { CheckpointStore } from "./checkpoint.store.js";
import { parseIgnoreList } from "./side-effects.js";
import { ForkService, parseInstanceAllowlist } from "./fork.service.js";

export * from "./types.js";
export { CheckpointError, CheckpointService } from "./checkpoint.service.js";
export { CheckpointStore } from "./checkpoint.store.js";
export { ForkService } from "./fork.service.js";

export function checkpointDataDir(): string {
  return env.CHECKPOINT_DATA_DIR || path.join(os.tmpdir(), "steel-checkpoints");
}

/**
 * Builds the checkpoint service and registers its CDP plugin. Nothing is captured
 * unless a session opts in (`checkpoints.auto`) or a checkpoint is requested via the API.
 */
export function createCheckpoints(server: FastifyInstance): {
  service: CheckpointService;
  forks: ForkService;
  plugin: CheckpointPlugin;
} {
  const store = new CheckpointStore({
    dir: checkpointDataDir(),
    maxPerSession: env.CHECKPOINT_MAX_PER_SESSION,
  });
  const sessionId = () => server.sessionService.activeSession.id;
  const service = new CheckpointService(
    server.cdpService,
    { id: sessionId },
    store,
    server.log.child({ component: "checkpoints" }),
    {
      restoreTarget: server.cdpService,
      staleMs: env.CHECKPOINT_STALE_MS,
      relaunch: async (sessionContext) => {
        const last = server.sessionService.lastStartOptions;
        if (!last) throw new Error("This session was not started via the API; cannot relaunch it");
        await server.sessionService.startSession({
          ...last,
          sessionId: server.sessionService.activeSession.id,
          // Keep the same fingerprint so the site sees the same browser.
          fingerprint: server.cdpService.getFingerprintData() ?? last.fingerprint,
          sessionContext,
        });
      },
    },
  );
  const plugin = new CheckpointPlugin({
    service,
    sessionId,
    events: server.cdpService.getInstrumentationLogger(),
    debounceMs: env.CHECKPOINT_AUTO_DEBOUNCE_MS,
    ignore: parseIgnoreList(env.CHECKPOINT_SIDE_EFFECT_IGNORE),
  });
  service.setAutoCaptureSuspender(() => plugin.suspend());
  server.cdpService.registerPlugin(plugin);

  const forks = new ForkService(service, {
    allowedInstances: parseInstanceAllowlist(env.CHECKPOINT_FORK_INSTANCES),
    logger: server.log.child({ component: "checkpoint-forks" }),
    sessionConfig: (sessionId) => {
      const last = server.sessionService.lastStartOptions;
      // Only the live session's start options describe this checkpoint's browser.
      if (!last || server.sessionService.activeSession.id !== sessionId) return {};
      return {
        userAgent: last.userAgent,
        proxyUrl: last.proxyUrl,
        dimensions: last.dimensions,
        timezone: last.timezone,
        blockAds: last.blockAds,
        deviceConfig: last.deviceConfig,
        checkpoints: last.checkpoints,
      };
    },
  });
  return { service, forks, plugin };
}
