import os from "os";
import path from "path";

export interface UserDataDirOptions {
  userDataDir?: string;
  persist?: boolean;
}

/**
 * Resolves which Chrome user data directory a session should use.
 *
 * Precedence: an explicit `userDataDir` always wins; otherwise `persist: true`
 * selects the persistent directory; otherwise the ephemeral default is used
 * (`CHROME_USER_DATA_DIR` or `<tmp>/steel-chrome`).
 */
export function resolveUserDataDir(
  options: UserDataDirOptions,
  dirs: { persistentDir: string; envDir?: string; tmpDir?: string },
): string {
  return (
    options.userDataDir ??
    (options.persist === true
      ? dirs.persistentDir
      : dirs.envDir || path.join(dirs.tmpDir ?? os.tmpdir(), "steel-chrome"))
  );
}
