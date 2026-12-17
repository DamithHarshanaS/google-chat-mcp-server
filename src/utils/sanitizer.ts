/**
 * Built-in PII / secret sanitizer applied to every tool response.
 *
 * Chat messages routinely contain email addresses, IPs and pasted credentials.
 * This masks them before the text reaches the model. It is a best-effort
 * safety net, not a guarantee: review anything you share further.
 *
 * Disable with GOOGLE_CHAT_SANITIZE=false.
 */

export interface AuditEntry {
  type: string;
  placeholder: string;
}

export interface SanitizeResult {
  text: string;
  audit: AuditEntry[];
}

interface Rule {
  type: string;
  pattern: RegExp;
  /** Return null to keep the match unchanged. */
  replace?: (match: string, ...groups: string[]) => string | null;
}

// Tokens that look sensitive but are not, protected before the rules run and
// restored afterwards:
// - CVE / GHSA IDs ("CVE-2026-12345" would otherwise look like a phone number)
// - ISO dates and timestamps
// - dotted version numbers glued to a name or "v" prefix ("app-4.6.0.51", "v1.2.3.4")
//   or following a word like "version" / "update" / "release" ("version 4.6.0.51").
//   A bare "4.6.0.51" with no such context is still treated as an IP address.
const GUARDS: RegExp[] = [
  /\bCVE-\d{4}-\d{4,}\b/gi,
  /\bGHSA(?:-[23456789cfghjmpqrvwx]{4}){3}\b/gi,
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b/g,
  /(?:[A-Za-z][\w]*-|\bv)\d+(?:\.\d+){2,4}\b/g,
  /\b(?:version|ver|update|level|release|build|U2)\s*:?\s*\d+(?:\.\d+){2,4}\b/gi
];

const RULES: Rule[] = [
  { type: "PRIVATE_KEY", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { type: "BEARER_TOKEN", pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/g },
  { type: "JWT", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: "AWS_KEY", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { type: "GOOGLE_API_KEY", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    type: "CREDENTIAL",
    pattern: /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?key|token)\b(\s*[:=]\s*)("?)([^\s"',;]{3,})\3/gi,
    replace: (_m, key: string, sep: string, quote: string) => `${key}${sep}${quote}[REDACTED]${quote}`
  },
  { type: "EMAIL", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  {
    // Skip when the dotted quad is part of a longer dotted run (a version like 1.2.3.4.5).
    type: "IP",
    pattern: /(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\w.]*\d)/g
  },
  // Phone numbers need an explicit international "+" prefix to keep false positives low.
  { type: "PHONE", pattern: /(?<![\w+])\+\d{1,3}[\s.-]?(?:\(?\d{1,4}\)?[\s.-]?){2,4}\d{2,4}\b/g }
];

/**
 * Mask sensitive values in text.
 * @param text Input text.
 * @returns Masked text and an audit of what was replaced (types only, never the originals).
 */
export function sanitizeWithAudit(text: string): SanitizeResult {
  if (process.env.GOOGLE_CHAT_SANITIZE === "false" || text.length === 0) {
    return { text, audit: [] };
  }

  const protectedTokens: string[] = [];
  let result = text;
  for (const guard of GUARDS) {
    result = result.replace(guard, (m) => {
      protectedTokens.push(m);
      return `\u0000G${protectedTokens.length - 1}\u0000`;
    });
  }

  const audit: AuditEntry[] = [];
  for (const rule of RULES) {
    result = result.replace(rule.pattern, (match: string, ...groups: string[]) => {
      const custom = rule.replace ? rule.replace(match, ...groups) : undefined;
      if (custom === null) return match;
      const placeholder = custom ?? `[${rule.type}]`;
      audit.push({ type: rule.type, placeholder });
      return placeholder;
    });
  }

  result = result.replace(/\u0000G(\d+)\u0000/g, (_m, i: string) => protectedTokens[Number(i)] ?? _m);
  return { text: result, audit };
}
