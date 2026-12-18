import { describe, expect, it } from "vitest";
import { debuggingOrigin, devtoolsPageTarget, remoteDebuggingArgs } from "./debug-port.js";

describe("remoteDebuggingArgs", () => {
  it("uses CHROME_DEBUG_PORT and CHROME_DEBUG_ADDRESS", () => {
    expect(
      remoteDebuggingArgs({ CHROME_DEBUG_PORT: "9222", CHROME_DEBUG_ADDRESS: "127.0.0.1" }),
    ).toEqual(["--remote-debugging-port=9222", "--remote-debugging-address=127.0.0.1"]);
    expect(
      remoteDebuggingArgs({ CHROME_DEBUG_PORT: "0", CHROME_DEBUG_ADDRESS: "0.0.0.0" }),
    ).toEqual(["--remote-debugging-port=0", "--remote-debugging-address=0.0.0.0"]);
  });

  it("leaves out a switch the caller already passes", () => {
    const env = { CHROME_DEBUG_PORT: "9222", CHROME_DEBUG_ADDRESS: "127.0.0.1" };
    expect(remoteDebuggingArgs(env, ["--no-sandbox", "--remote-debugging-port=0"])).toEqual([
      "--remote-debugging-address=127.0.0.1",
    ]);
    expect(
      remoteDebuggingArgs(env, ["--remote-debugging-address=::1", "--remote-debugging-port=9333"]),
    ).toEqual([]);
    // A different switch that shares the prefix does not count.
    expect(remoteDebuggingArgs(env, ["--remote-debugging-pipe"])).toHaveLength(2);
  });
});

describe("debuggingOrigin", () => {
  it("reads the bound host and port from the browser endpoint", () => {
    expect(debuggingOrigin("ws://127.0.0.1:53211/devtools/browser/abc")).toBe(
      "http://127.0.0.1:53211",
    );
    expect(debuggingOrigin("ws://[::1]:9222/devtools/browser/abc")).toBe("http://[::1]:9222");
  });

  it("is null before launch or for garbage", () => {
    expect(debuggingOrigin(null)).toBeNull();
    expect(debuggingOrigin("not a url")).toBeNull();
  });
});

describe("devtoolsPageTarget", () => {
  const origin = "http://127.0.0.1:53211";

  it("maps /devtools/page/<id> to the page on Chrome's port", () => {
    expect(devtoolsPageTarget("/devtools/page/ABC123", origin)).toBe(
      "ws://127.0.0.1:53211/devtools/page/ABC123",
    );
    expect(devtoolsPageTarget("/devtools/page/ABC123?x=1", origin)).toBe(
      "ws://127.0.0.1:53211/devtools/page/ABC123",
    );
  });

  it("ignores every other path", () => {
    expect(devtoolsPageTarget("/", origin)).toBeNull();
    expect(devtoolsPageTarget("/devtools/browser/abc", origin)).toBeNull();
    expect(devtoolsPageTarget("/devtools/page/../browser/abc", origin)).toBeNull();
    expect(devtoolsPageTarget("/devtools/page/a/b", origin)).toBeNull();
    expect(devtoolsPageTarget("/devtools/page/ABC", null)).toBeNull();
  });
});
