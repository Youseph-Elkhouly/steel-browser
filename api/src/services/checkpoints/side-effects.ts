import type { SideEffect } from "./types.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MUTATING_RESOURCE_TYPES = new Set(["Document", "XHR", "Fetch", "Other"]);

/** Analytics endpoints whose POSTs are noise, not user-visible side effects. */
export const DEFAULT_SIDE_EFFECT_IGNORE = [
  "google-analytics.com/",
  "analytics.google.com/",
  "googletagmanager.com/",
  "doubleclick.net/",
  "/collect?",
  "segment.io/",
  "api.segment.io/",
  "mixpanel.com/track",
  "sentry.io/api/",
  "ingest.sentry.io/",
  "datadoghq.com/api/",
  "browser-intake-",
  "hotjar.com/",
  "clarity.ms/",
  "posthog.com/",
  "/__steel_checkpoint_restore__",
];

export function parseIgnoreList(raw: string | undefined): string[] {
  const extra = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...DEFAULT_SIDE_EFFECT_IGNORE, ...extra];
}

export interface ObservedRequest {
  method: string;
  url: string;
  resourceType?: string;
}

/**
 * Returns a SideEffect when a request could have changed server state:
 * a non-safe method on a document/XHR/fetch/other request that is not
 * a beacon (`Ping`) or a known analytics endpoint.
 */
export function classifySideEffect(
  request: ObservedRequest,
  ignore: readonly string[],
  at: Date = new Date(),
): SideEffect | null {
  const method = request.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return null;

  const resourceType = request.resourceType ?? "Other";
  // navigator.sendBeacon and <a ping> are reported as "Ping".
  if (resourceType === "Ping" || !MUTATING_RESOURCE_TYPES.has(resourceType)) return null;

  if (!/^https?:\/\//i.test(request.url)) return null;
  if (ignore.some((pattern) => request.url.includes(pattern))) return null;

  return { method, url: request.url, resourceType, at: at.toISOString() };
}
