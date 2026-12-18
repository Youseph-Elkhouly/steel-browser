import { describe, expect, it } from "vitest";
import { instanceId, instanceScopedPath } from "./instance.js";

const exists = (paths: string[]) => (p: string) => paths.includes(p);

describe("instanceScopedPath", () => {
  it("gives each PORT its own default dir", () => {
    const a = instanceScopedPath("/tmp/steel-chrome", { PORT: "3101" }, exists([]));
    const b = instanceScopedPath("/tmp/steel-chrome", { PORT: "3102" }, exists([]));
    expect(a).toBe("/tmp/steel-chrome-3101");
    expect(b).toBe("/tmp/steel-chrome-3102");
  });

  it("keeps an existing legacy dir on the default port", () => {
    expect(
      instanceScopedPath("/tmp/steel-chrome", { PORT: "3000" }, exists(["/tmp/steel-chrome"])),
    ).toBe("/tmp/steel-chrome");
    // Fresh machine: the default port gets a scoped dir too.
    expect(instanceScopedPath("/tmp/steel-chrome", { PORT: "3000" }, exists([]))).toBe(
      "/tmp/steel-chrome-3000",
    );
    // Another port never reuses the legacy dir, even if it exists.
    expect(
      instanceScopedPath("/tmp/steel-chrome", { PORT: "3001" }, exists(["/tmp/steel-chrome"])),
    ).toBe("/tmp/steel-chrome-3001");
  });

  it("prefers STEEL_INSTANCE_ID over PORT", () => {
    const source = { PORT: "3000", STEEL_INSTANCE_ID: "worker-a" };
    expect(instanceId(source)).toBe("worker-a");
    expect(instanceScopedPath("/files", source, exists(["/files"]))).toBe("/files-worker-a");
  });
});
