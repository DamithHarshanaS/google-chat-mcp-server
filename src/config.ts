import { readFileSync, writeFileSync, renameSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { AppConfig } from "./types.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Resolve the absolute path to config.json.
 *
 * MCP clients launch this server with an arbitrary working directory (Claude Code
 * uses the project root), so the path must be anchored to the package itself
 * rather than to process.cwd(). GOOGLE_CHAT_CONFIG overrides it, which lets
 * the credentials live outside the repo.
 * @returns Absolute path to the config file.
 */
export function getConfigPath(): string {
  const override = process.env.GOOGLE_CHAT_CONFIG;
  if (typeof override === "string" && override.trim().length > 0) {
    return path.resolve(override.trim());
  }

  return path.join(PACKAGE_ROOT, "config.json");
}

const googleSchema = z.object({
  client_id: z.string().min(1, "google.client_id is required"),
  client_secret: z.string().min(1, "google.client_secret is required"),
  redirect_uri: z.string().default(""),
  access_token: z.string(),
  refresh_token: z.string(),
  token_expiry: z.string()
});

const loggingSchema = z.object({
  level: z.string().min(1, "logging.level is required"),
  enable_request_log: z.boolean(),
  request_log_dir: z.string().min(1, "logging.request_log_dir is required")
});

const configSchema = z.object({
  google: googleSchema,
  logging: loggingSchema
});

let cachedConfig: AppConfig | null = null;

/**
 * Load, parse, and validate config.json from the project root.
 * @param forceReload Whether to bypass the singleton cache.
 * @returns The validated application configuration.
 */
export function loadConfig(forceReload = false): AppConfig {
  if (cachedConfig !== null && !forceReload) {
    return cachedConfig;
  }

  const configPath = getConfigPath();

  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    const validated = configSchema.parse(parsed);

    // Same reasoning as getConfigPath: a relative log dir must not follow the
    // client's working directory around.
    validated.logging.request_log_dir = path.resolve(PACKAGE_ROOT, validated.logging.request_log_dir);

    cachedConfig = validated;
    return cachedConfig;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const details = error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid config.json: ${details}`);
    }

    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `config.json not found at ${configPath}. Copy config.json.example to config.json, fill in client_id / ` +
          "client_secret, then run 'npm run setup-auth' (or set GOOGLE_CHAT_CONFIG to the file's path)."
      );
    }

    // V8's JSON.parse messages quote a snippet of the source text, which here
    // could be part of a token or client secret, so report the position only.
    if (error instanceof SyntaxError) {
      const where = error.message.match(/position \d+(?: \(line \d+ column \d+\))?/)?.[0] ?? "unknown position";
      throw new Error(`Failed to load config.json at ${configPath}: invalid JSON at ${where}`);
    }

    const message = error instanceof Error ? error.message : "Unknown config parsing error";
    throw new Error(`Failed to load config.json at ${configPath}: ${message}`);
  }
}

/**
 * Atomically replace config.json with the given object (owner read/write only).
 *
 * Writing to a temp file and renaming means a concurrent reader (a second
 * server process started by another Claude session, or setup-auth) never sees
 * a half-written file. Symlinks are resolved so the real file is replaced.
 * @param data Full config object to write.
 * @returns Void.
 */
export function writeConfigFileAtomic(data: unknown): void {
  let target = getConfigPath();
  try {
    target = realpathSync(target);
  } catch {
    // File does not exist yet: write to the configured path.
  }

  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file was never created or already renamed.
    }
    throw error;
  }
}
