import type { OAuth2Client } from "google-auth-library";
import { sanitizeWithAudit } from "./sanitizer.js";
import { logger, logToolCall } from "../logger.js";
import { normaliseError } from "./errorHandler.js";
import { getAuthProblem } from "../auth.js";

export interface ContentResponse {
  [x: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
}

/**
 * Redact sensitive fields recursively from objects and arrays before logging.
 * @param value Unknown input to sanitize.
 * @returns Sanitized copy safe for logs.
 */
function sanitiseForLogs(value: unknown): unknown {
  const redactedKeyRegex = /(token|secret|password|key)/i;

  if (Array.isArray(value)) {
    return value.map((item) => sanitiseForLogs(item));
  }

  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = redactedKeyRegex.test(k) ? "[REDACTED]" : sanitiseForLogs(v);
    }
    return result;
  }

  return value;
}

/**
 * Wrap an MCP tool handler with logging, timing, error handling and PII
 * sanitization. Chat messages routinely contain customer emails, IPs and
 * pasted credentials, so every response passes through the built-in sanitizer
 * (src/utils/sanitizer.ts) before it reaches the model. Set
 * GOOGLE_CHAT_SANITIZE=false to disable it.
 * @param toolName Name of the registered tool.
 * @param handler Underlying tool implementation.
 * @param auth Authenticated OAuth2 client.
 * @returns MCP SDK-compatible tool handler.
 */
export function wrapTool<TInput, TOutput>(
  toolName: string,
  handler: (input: TInput, auth: OAuth2Client) => Promise<TOutput>,
  auth: OAuth2Client
): (input: TInput, extra: unknown) => Promise<ContentResponse> {
  return async (input: TInput): Promise<ContentResponse> => {
    const startTime = Date.now();
    const safeInput = sanitiseForLogs(input);
    logger.debug(`[TOOL:START] ${toolName} input=${JSON.stringify(safeInput)}`);

    try {
      const authProblem = getAuthProblem();
      if (authProblem !== null) {
        throw { message: authProblem, code: "NOT_AUTHORISED", retryable: false };
      }

      const result = await handler(input, auth);
      const latencyMs = Date.now() - startTime;
      const { text, audit } = sanitizeWithAudit(JSON.stringify(result, null, 2));

      if (audit.length > 0) {
        const types = [...new Set(audit.map((entry) => entry.type))].join(", ");
        logger.info(`[SANITIZE] ${toolName} masked ${audit.length} value(s): ${types}`);
      }

      logger.info(`[TOOL:OK] ${toolName} latency=${latencyMs}ms`);
      logToolCall({ tool: toolName, input: safeInput, success: true, latency_ms: latencyMs });

      return { content: [{ type: "text", text }] };
    } catch (err) {
      const latencyMs = Date.now() - startTime;
      const normalised = normaliseError(err);

      logger.error(`[TOOL:ERROR] ${toolName} error=${normalised.message} latency=${latencyMs}ms`);
      logToolCall({ tool: toolName, input: safeInput, success: false, latency_ms: latencyMs, error: normalised.message });

      throw new Error(`${normalised.message} (code=${normalised.code}, retryable=${String(normalised.retryable)})`);
    }
  };
}
