import { GaxiosError } from "gaxios";
import { ZodError } from "zod";

export interface NormalisedError {
  message: string;
  code: string;
  retryable: boolean;
}

/**
 * Determine whether an HTTP status is retryable.
 * @param status HTTP status code.
 * @returns True when requests may be retried safely.
 */
function isRetryableStatus(status?: number): boolean {
  return status === 429 || status === 500 || status === 503;
}

/**
 * Determine whether an HTTP status should be treated as non-retryable.
 * @param status HTTP status code.
 * @returns True when retries should not be attempted.
 */
function isNonRetryableStatus(status?: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404;
}

const SETUP_AUTH =
  "Run 'npm run setup-auth' in the google-chat-mcp-server folder, then restart your MCP client.";

/**
 * Map well-known auth/setup failures to a message that tells the user what to do.
 * @param status HTTP status code.
 * @param oauthError OAuth token-endpoint error code, if any.
 * @param detail Error message plus API error body, for pattern matching.
 * @returns Hint, or null when the error is not a known setup problem.
 */
function actionableHint(
  status: number | undefined,
  oauthError: string | undefined,
  detail: string
): { message: string; code: string } | null {
  if (oauthError === "invalid_grant") {
    return {
      code: "AUTH_EXPIRED",
      message:
        "the saved refresh token is expired or revoked (invalid_grant). " +
        `${SETUP_AUTH} If the OAuth consent screen is in "Testing" status, Google expires refresh tokens after 7 days.`
    };
  }
  if (oauthError === "invalid_client" || oauthError === "unauthorized_client") {
    return { code: "AUTH_CLIENT", message: `the OAuth client was rejected (${oauthError}). Check client_id / client_secret in config.json, then ${SETUP_AUTH}` };
  }
  if (status === 401) {
    return { code: "UNAUTHENTICATED", message: `Google rejected the saved credentials. ${SETUP_AUTH}` };
  }
  if (status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes/i.test(detail)) {
    return { code: "SCOPE_INSUFFICIENT", message: `the token is missing a required OAuth scope. ${SETUP_AUTH}` };
  }
  if (status === 403 && /SERVICE_DISABLED|has not been used in project|is disabled/i.test(detail)) {
    return {
      code: "API_DISABLED",
      message: "the Google Chat API or People API is not enabled in the OAuth client's Cloud project. Enable it in the Cloud console, wait a few minutes, and retry."
    };
  }
  if (status === 404 && /Chat app not found/i.test(detail)) {
    return {
      code: "CHAT_APP_NOT_CONFIGURED",
      message: "the Google Chat API has no app configuration in this Cloud project. Fill in Google Chat API > Configuration (app name, avatar URL, description) and save."
    };
  }
  return null;
}

/**
 * Normalize unknown errors into a stable error shape.
 * @param err Unknown thrown value.
 * @returns Normalized error details.
 */
export function normaliseError(err: unknown): NormalisedError {
  if (
    err !== null &&
    typeof err === "object" &&
    "message" in err &&
    "code" in err &&
    "retryable" in err
  ) {
    const maybeNormalised = err as {
      message?: unknown;
      code?: unknown;
      retryable?: unknown;
    };

    if (
      typeof maybeNormalised.message === "string" &&
      typeof maybeNormalised.code === "string" &&
      typeof maybeNormalised.retryable === "boolean"
    ) {
      return {
        message: maybeNormalised.message,
        code: maybeNormalised.code,
        retryable: maybeNormalised.retryable
      };
    }
  }

  if (err instanceof GaxiosError) {
    const status = err.response?.status;
    const data: unknown = err.response?.data;
    const body = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
    // Google APIs use { error: { code, status, message, details } }; the OAuth
    // token endpoint uses { error: "invalid_grant", error_description }.
    const apiError = typeof body.error === "object" && body.error !== null ? (body.error as Record<string, unknown>) : undefined;
    const oauthError = typeof body.error === "string" ? body.error : undefined;
    const googleCode = oauthError ?? String(apiError?.status ?? apiError?.code ?? "GOOGLE_API_ERROR");

    const hint = actionableHint(status, oauthError, `${err.message} ${JSON.stringify(apiError ?? "")}`);
    if (hint !== null) {
      return { message: `Google API error${status ? ` (${status})` : ""}: ${hint.message}`, code: hint.code, retryable: false };
    }

    return {
      message: `Google API error${status ? ` (${status})` : ""}: ${err.message}`,
      code: googleCode,
      retryable: isRetryableStatus(status) ? true : !isNonRetryableStatus(status)
    };
  }

  if (err instanceof ZodError) {
    const message = err.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    return {
      message: `Validation error: ${message}`,
      code: "VALIDATION_ERROR",
      retryable: false
    };
  }

  if (err instanceof Error) {
    return {
      message: err.message,
      code: "ERROR",
      retryable: false
    };
  }

  return {
    message: `Unknown error: ${String(err)}`,
    code: "UNKNOWN_ERROR",
    retryable: false
  };
}
