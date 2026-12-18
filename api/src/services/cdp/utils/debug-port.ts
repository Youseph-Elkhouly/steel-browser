export interface RemoteDebuggingEnv {
  CHROME_DEBUG_PORT: string;
  CHROME_DEBUG_ADDRESS: string;
}

const SWITCHES = ["--remote-debugging-port", "--remote-debugging-address"] as const;

function hasSwitch(args: readonly string[], name: string): boolean {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

/**
 * Chrome's raw remote-debugging flags. A switch the caller already passes (session `args` or
 * CHROME_ARGS) wins, so it is left out here instead of relying on Chrome taking the last copy.
 */
export function remoteDebuggingArgs(
  source: RemoteDebuggingEnv,
  userArgs: readonly string[] = [],
): string[] {
  const values: Record<(typeof SWITCHES)[number], string> = {
    "--remote-debugging-port": source.CHROME_DEBUG_PORT,
    "--remote-debugging-address": source.CHROME_DEBUG_ADDRESS,
  };
  return SWITCHES.filter((name) => !hasSwitch(userArgs, name)).map(
    (name) => `${name}=${values[name]}`,
  );
}

/**
 * `http://host:port` of Chrome's debugging server, read from the browser websocket endpoint.
 * This is the port Chrome actually bound, which differs from CHROME_DEBUG_PORT when that is 0.
 */
export function debuggingOrigin(wsEndpoint: string | null): string | null {
  if (!wsEndpoint) return null;
  try {
    const url = new URL(wsEndpoint);
    return `${url.protocol === "wss:" ? "https" : "http"}://${url.host}`;
  } catch {
    return null;
  }
}

const DEVTOOLS_PAGE_PATH = /^\/devtools\/page\/([A-Za-z0-9_-]{1,128})$/;

/**
 * Websocket URL of a page target on Chrome's debugging server for a `/devtools/page/<id>`
 * request, or null when the request is for anything else.
 */
export function devtoolsPageTarget(
  requestUrl: string | undefined,
  origin: string | null,
): string | null {
  if (!requestUrl || !origin) return null;
  const pathname = requestUrl.split("?", 1)[0];
  const match = DEVTOOLS_PAGE_PATH.exec(pathname);
  if (!match) return null;
  return `${origin.replace(/^http/, "ws")}/devtools/page/${match[1]}`;
}
