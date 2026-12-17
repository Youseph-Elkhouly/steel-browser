import path from "path";
import { describe, expect, it } from "vitest";
import { resolveUserDataDir } from "./user-data-dir.js";

const dirs = { persistentDir: "/app/user-data-dir", envDir: undefined, tmpDir: "/tmp" };

describe("resolveUserDataDir", () => {
  it("uses a caller-supplied userDataDir (regression: was ignored, upstream #347)", () => {
    expect(resolveUserDataDir({ userDataDir: "/custom/profile" }, dirs)).toBe("/custom/profile");
  });

  it("prefers userDataDir over persist", () => {
    expect(resolveUserDataDir({ userDataDir: "/custom/profile", persist: true }, dirs)).toBe(
      "/custom/profile",
    );
  });

  it("uses the persistent dir when persist is true", () => {
    expect(resolveUserDataDir({ persist: true }, dirs)).toBe("/app/user-data-dir");
  });

  it("uses CHROME_USER_DATA_DIR when set and not persisting", () => {
    expect(resolveUserDataDir({}, { ...dirs, envDir: "/env/chrome" })).toBe("/env/chrome");
  });

  it("falls back to <tmp>/steel-chrome", () => {
    expect(resolveUserDataDir({ persist: false }, dirs)).toBe(path.join("/tmp", "steel-chrome"));
  });
});
