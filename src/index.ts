#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { initializeLogger, logger, logFatalSync } from "./logger.js";
import { getAuthClient } from "./auth.js";
import { registerChatTools, TOOL_COUNT } from "./tools/index.js";

const SERVER_NAME = "google-chat";
const SERVER_VERSION = "1.0.0";

/**
 * Register process signal listeners for graceful shutdown.
 * @returns Void.
 */
function setupSignalHandlers(): void {
  const shutdown = (signal: string): void => {
    logger.info(`[SHUTDOWN] Received ${signal}. Stopping MCP server gracefully.`);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * Bootstrap and run the MCP server.
 * @returns Promise that resolves when startup completes.
 */
async function startServer(): Promise<void> {
  try {
    const config = loadConfig();
    initializeLogger(config);
    logger.info(`[STARTUP] ${SERVER_NAME} v${SERVER_VERSION}`);

    const authClient = getAuthClient(config);
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

    registerChatTools(server, authClient);
    logger.info(`[STARTUP] ${TOOL_COUNT} Google Chat tools registered (read-only)`);

    await server.connect(new StdioServerTransport());
    logger.info("MCP server running - waiting for Claude CLI connection");

    setupSignalHandlers();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const logFile = logFatalSync(`[STARTUP] Failed to start ${SERVER_NAME} MCP server: ${message}`);
    if (logFile !== null) process.stderr.write(`See ${logFile}\n`);
    process.exit(1);
  }
}

process.on("uncaughtException", (error) => {
  logFatalSync(`[CRASH] Uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error(`[CRASH] Unhandled promise rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

await startServer();
