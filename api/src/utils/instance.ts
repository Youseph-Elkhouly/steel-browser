import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "../env.js";

export interface InstanceEnv {
  PORT: string;
  STEEL_INSTANCE_ID?: string;
}

const LEGACY_PORT = "3000";

/** Identifier that keeps this process's default data dirs apart from other API processes. */
export function instanceId(source: InstanceEnv = env): string {
  return source.STEEL_INSTANCE_ID || source.PORT;
}

/**
 * Returns `<base>-<instance id>` so two API processes on one machine don't share a Chrome
 * profile, download dir or log database. For backward compatibility a process on the default
 * port without STEEL_INSTANCE_ID keeps using `<base>` if that directory already exists.
 */
export function instanceScopedPath(
  base: string,
  source: InstanceEnv = env,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  if (!source.STEEL_INSTANCE_ID && source.PORT === LEGACY_PORT && exists(base)) return base;
  return `${base}-${instanceId(source)}`;
}

/** Default Chrome profile dir when CHROME_USER_DATA_DIR is not set. */
export function defaultUserDataDir(): string {
  return env.CHROME_USER_DATA_DIR || instanceScopedPath(path.join(os.tmpdir(), "steel-chrome"));
}
