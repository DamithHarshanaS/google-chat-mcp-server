import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import type { AppConfig, ToolLogEntry } from "./types.js";
import { PACKAGE_ROOT } from "./config.js";

const { combine, timestamp, printf, colorize, json } = winston.format;

let requestLogger: winston.Logger | null = null;

/**
 * Build the console formatter string.
 * @param useColor Whether to colorize the log level.
 * @returns A Winston formatter for console logs.
 */
function getConsoleFormat(useColor: boolean): winston.Logform.Format {
  const base = [
    timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
    printf(({ timestamp: ts, level, message, context }) => {
      const contextValue = typeof context === "string" && context.length > 0 ? context : "APP";
      return `[${ts}] [${level}] [${contextValue}] ${message}`;
    })
  ];

  if (useColor) {
    return combine(colorize({ all: true }), ...base);
  }

  return combine(...base);
}

/**
 * Directory for the server log file. GOOGLE_CHAT_LOG_DIR overrides it ("none"
 * disables file logging); otherwise <package>/logs until config.json's
 * logging.request_log_dir is known.
 * @returns Absolute directory, null when disabled, undefined when not set.
 */
function envLogDir(): string | null | undefined {
  const value = process.env.GOOGLE_CHAT_LOG_DIR?.trim();
  if (!value) return undefined;
  return value.toLowerCase() === "none" ? null : path.resolve(value);
}

const initialLogDir = envLogDir();
let serverLogDir: string | null = initialLogDir === undefined ? path.join(PACKAGE_ROOT, "logs") : initialLogDir;
let fileTransport: DailyRotateFile | null = null;

/**
 * Today's server log file name, matching the DailyRotateFile pattern (local date).
 * @param dir Log directory.
 * @returns Absolute file path.
 */
function serverLogFile(dir: string): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return path.join(dir, `server-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`);
}

/**
 * Point the file transport at a directory (or remove it). A failing file
 * transport must never take the server down, so errors just drop it.
 * @param target Winston logger.
 * @param dir Log directory, or null to disable.
 * @returns Void.
 */
function attachFileTransport(target: winston.Logger, dir: string | null): void {
  if (fileTransport !== null) {
    target.remove(fileTransport);
    fileTransport = null;
  }
  serverLogDir = dir;
  if (dir === null) return;

  try {
    const transport = new DailyRotateFile({
      filename: path.join(dir, "server-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      maxFiles: "14d",
      maxSize: "20m",
      format: getConsoleFormat(false)
    });
    transport.on("error", (error: Error) => {
      process.stderr.write(`[logger] file logging disabled: ${error.message}\n`);
      target.remove(transport);
      if (fileTransport === transport) fileTransport = null;
    });
    target.add(transport);
    fileTransport = transport;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[logger] file logging disabled: ${message}\n`);
  }
}

/**
 * Main logger instance for general app logs.
 * @returns A configured Winston logger.
 */
function createBaseLogger(): winston.Logger {
  const base = winston.createLogger({
    level: "info",
    // Console goes to stderr only: stdout is reserved for the MCP JSON-RPC
    // stream, and any log line written there corrupts the protocol. The file
    // transport exists because MCP clients often hide a server's stderr, so a
    // startup failure would otherwise leave no trace.
    transports: [
      new winston.transports.Console({
        stderrLevels: ["error", "warn", "info", "http", "verbose", "debug", "silly"],
        format: getConsoleFormat(process.env.NODE_ENV !== "production"),
      }),
    ]
  });
  attachFileTransport(base, serverLogDir);
  return base;
}

export const logger = createBaseLogger();

/**
 * Log a fatal error synchronously (stderr + server log file) so it survives
 * an immediate process.exit(), which would drop winston's buffered writes.
 * @param message Message to record. Must not contain secrets.
 * @returns Path of the log file written, or null if none.
 */
export function logFatalSync(message: string): string | null {
  const stamp = new Date().toISOString();
  process.stderr.write(`[${stamp}] [error] [FATAL] ${message}\n`);
  if (serverLogDir === null) return null;

  try {
    mkdirSync(serverLogDir, { recursive: true });
    const file = serverLogFile(serverLogDir);
    appendFileSync(file, `[${stamp}] [error] [FATAL] ${message}\n`, "utf-8");
    return file;
  } catch {
    return null;
  }
}

/**
 * Initialize logger transports based on app configuration.
 * @param config Validated app configuration.
 * @returns The configured main logger.
 */
export function initializeLogger(config: AppConfig): winston.Logger {
  logger.level = config.logging.level;

  // Follow config.json's log directory unless GOOGLE_CHAT_LOG_DIR pinned one.
  if (envLogDir() === undefined && serverLogDir !== config.logging.request_log_dir) {
    attachFileTransport(logger, config.logging.request_log_dir);
  }

  if (config.logging.enable_request_log) {
    const filePath = path.join(config.logging.request_log_dir, "requests-%DATE%.log");
    requestLogger = winston.createLogger({
      level: "info",
      format: combine(timestamp(), json()),
      transports: [
        new DailyRotateFile({
          filename: filePath,
          datePattern: "YYYY-MM-DD",
          maxFiles: "14d",
          maxSize: "20m"
        })
      ]
    });
  } else {
    requestLogger = null;
  }

  return logger;
}

/**
 * Write a structured tool invocation record to request logs when enabled.
 * @param entry Structured tool call entry.
 * @returns Void.
 */
export function logToolCall(entry: ToolLogEntry): void {
  if (requestLogger === null) {
    return;
  }

  requestLogger.info({
    timestamp: entry.timestamp ?? new Date().toISOString(),
    tool: entry.tool,
    input: entry.input,
    success: entry.success,
    latency_ms: entry.latency_ms,
    result_summary: entry.result_summary ?? null,
    error: entry.error ?? null
  });
}
