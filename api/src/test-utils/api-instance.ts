import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface ApiInstance {
  port: number;
  baseUrl: string;
  dataDir: string;
  process: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
}

/**
 * Starts the API from source as a child process on `port`, with Chrome on a free debugging
 * port and every data dir under a fresh temp dir. Resolves once `/v1/sessions` answers.
 */
export async function startApiInstance(
  port: number,
  extraEnv: Record<string, string> = {},
  timeoutMs = 60_000,
): Promise<ApiInstance> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `steel-instance-${port}-`));
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: API_ROOT,
    env: {
      ...process.env,
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(port),
      STEEL_INSTANCE_ID: `test-${port}`,
      CHROME_DEBUG_PORT: "0",
      CHROME_USER_DATA_DIR: path.join(dataDir, "chrome"),
      LOG_STORAGE_PATH: path.join(dataDir, "logs", "logs.duckdb"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (chunk) => (output = (output + chunk).slice(-20_000)));
  child.stderr!.on("data", (chunk) => (output = (output + chunk).slice(-20_000)));

  const baseUrl = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(timer);
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await stop();
      throw new Error(`API on ${port} exited with ${child.exitCode}:\n${output.slice(-4000)}`);
    }
    try {
      const response = await fetch(`${baseUrl}/v1/sessions`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        return { port, baseUrl, dataDir, process: child, output: () => output, stop };
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stop();
  throw new Error(
    `API on ${port} did not become healthy in ${timeoutMs}ms:\n${output.slice(-4000)}`,
  );
}

export async function apiJson<T>(
  baseUrl: string,
  pathname: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: init.body === undefined ? undefined : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${pathname} returned ${response.status}: ${text}`);
  return JSON.parse(text) as T;
}
