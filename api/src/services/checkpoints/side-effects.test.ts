import { describe, expect, it } from "vitest";
import { classifySideEffect, parseIgnoreList } from "./side-effects.js";

const ignore = parseIgnoreList(undefined);
const at = new Date("2026-01-01T00:00:00.000Z");

describe("classifySideEffect", () => {
  it("treats a form POST navigation as a side effect", () => {
    expect(
      classifySideEffect(
        { method: "POST", url: "https://shop.test/checkout", resourceType: "Document" },
        ignore,
        at,
      ),
    ).toEqual({
      method: "POST",
      url: "https://shop.test/checkout",
      resourceType: "Document",
      at: "2026-01-01T00:00:00.000Z",
    });
  });

  it.each(["XHR", "Fetch", "Other"])("treats a DELETE %s as a side effect", (resourceType) => {
    expect(
      classifySideEffect({ method: "delete", url: "https://a.test/x", resourceType }, ignore),
    ).not.toBeNull();
  });

  it.each(["GET", "HEAD", "OPTIONS"])("ignores safe method %s", (method) => {
    expect(
      classifySideEffect({ method, url: "https://a.test/", resourceType: "Document" }, ignore),
    ).toBeNull();
  });

  it("ignores beacons", () => {
    expect(
      classifySideEffect({ method: "POST", url: "https://a.test/b", resourceType: "Ping" }, ignore),
    ).toBeNull();
  });

  it("ignores subresources that cannot mutate state", () => {
    expect(
      classifySideEffect(
        { method: "POST", url: "https://a.test/i", resourceType: "Image" },
        ignore,
      ),
    ).toBeNull();
  });

  it("ignores known analytics endpoints and configured patterns", () => {
    expect(
      classifySideEffect(
        {
          method: "POST",
          url: "https://www.google-analytics.com/g/collect",
          resourceType: "Fetch",
        },
        ignore,
      ),
    ).toBeNull();
    const custom = parseIgnoreList(" telemetry.internal/ ,, ");
    expect(custom).toContain("telemetry.internal/");
    expect(
      classifySideEffect(
        { method: "POST", url: "https://telemetry.internal/v1", resourceType: "XHR" },
        custom,
      ),
    ).toBeNull();
  });

  it("ignores non-http schemes", () => {
    expect(
      classifySideEffect(
        { method: "POST", url: "data:text/plain,x", resourceType: "Fetch" },
        ignore,
      ),
    ).toBeNull();
  });
});
