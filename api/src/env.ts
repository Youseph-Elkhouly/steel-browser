import { z } from "zod";
import { config } from "dotenv";

config();

const envSchema = z.object({
  NODE_ENV: z
    .enum(["test", "development", "staging", "production", "preview"])
    .default("development"),
  HOST: z.string().optional().default("0.0.0.0"),
  DOMAIN: z.string().optional(),
  PORT: z.string().optional().default("3000"),
  USE_SSL: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  // Public port for the DevTools frontend links. Unset: the API's own PORT, which proxies /devtools.
  CDP_REDIRECT_PORT: z.string().optional(),
  CDP_DOMAIN: z.string().optional(),
  PROXY_URL: z.string().optional(),
  DEFAULT_HEADERS: z
    .string()
    .optional()
    .transform((val) => (val ? JSON.parse(val) : {}))
    .pipe(z.record(z.string(), z.string()).optional().default({})),
  KILL_TIMEOUT: z.string().optional().default("0"),
  CHROME_EXECUTABLE_PATH: z.string().optional(),
  CHROME_HEADLESS: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("true"),
  DISPLAY: z.string().optional().default(":10"),
  ENABLE_CDP_LOGGING: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  LOG_CUSTOM_EMIT_EVENTS: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  ENABLE_VERBOSE_LOGGING: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  DEFAULT_TIMEZONE: z.string().optional(),
  TIMEZONE_SERVICE_URL: z.string().optional(),
  SKIP_FINGERPRINT_INJECTION: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  CHROME_ARGS: z
    .string()
    .optional()
    .transform((val) => (val ? val.split(" ").map((arg) => arg.trim()) : []))
    .prefault(""),
  FILTER_CHROME_ARGS: z
    .string()
    .optional()
    .transform((val) => (val ? val.split(" ").map((arg) => arg.trim()) : []))
    .prefault(""),
  DEBUG_CHROME_PROCESS: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  PROXY_INTERNAL_BYPASS: z.string().optional(),
  CHROME_USER_DATA_DIR: z.string().optional(),
  // Chrome's raw remote-debugging port. "0" lets Chrome pick a free port (needed to run several
  // API processes on one machine). Clients connect through the API's websocket proxy, not here.
  CHROME_DEBUG_PORT: z
    .string()
    .optional()
    .default("9222")
    .refine((val) => /^\d+$/.test(val) && Number(val) <= 65535, {
      message: "CHROME_DEBUG_PORT must be an integer between 0 and 65535",
    }),
  // Interface Chrome's raw debugging port listens on. Before this setting existed it was HOST
  // (0.0.0.0 by default), which exposed the unauthenticated port on every interface.
  CHROME_DEBUG_ADDRESS: z.string().optional().default("127.0.0.1"),
  // Suffix for this process's default data dirs (Chrome profile, files, logs). Defaults to PORT.
  STEEL_INSTANCE_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, "STEEL_INSTANCE_ID may only contain letters, digits, _ and -")
    .optional(),
  LOG_STORAGE_ENABLED: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  LOG_STORAGE_PATH: z.string().optional(),
  DISABLE_CHROME_SANDBOX: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
  ENABLE_COMMANDS_API: z
    .string()
    .optional()
    .transform((val) => val === "true" || val === "1")
    .prefault("false"),
});

export const env = envSchema.parse(process.env);
