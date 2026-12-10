import crypto from 'crypto';

export type LogLevel = 'info' | 'warn' | 'error';

const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|apikey|api_key|authorization|cookie|private_key|access_?token|refresh_?token|auth_?token|bearer_?token|token_?type|^token$)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bAIza[0-9A-Za-z\-_]{20,}\b/g,
  /\bAQ\.[A-Za-z0-9\-_]{20,}\b/g,
  /\bscrypt\$[a-f0-9]+\$[a-f0-9]+\b/gi,
  /rediss?:\/\/[^\s"'`]+/gi,
];

export const newCorrelationId = (): string => crypto.randomUUID();

/**
 * Redacts credentials, tokens, signed URL query tokens, and API keys from any log string.
 */
export const redactSensitiveText = (input: string): string => {
  let out = input.replace(/(\?token=)[^&\s"'`]+/gi, '$1[REDACTED]');
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
};

const sanitizeLogValue = (val: unknown, key?: string): unknown => {
  if (key && SENSITIVE_KEY_PATTERN.test(key)) {
    return '[REDACTED]';
  }
  if (typeof val === 'string') {
    const cleaned = redactSensitiveText(val);
    return cleaned.length > 500 ? `${cleaned.slice(0, 497)}...` : cleaned;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 20).map((item) => sanitizeLogValue(item));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = sanitizeLogValue(v, k);
    }
    return out;
  }
  return val;
};

/**
 * Emits a structured single-line JSON telemetry event with automatic secret redaction.
 */
export const logAiEvent = (
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {}
): void => {
  const entry = {
    ts: new Date().toISOString(),
    level,
    component: 'aegis-ai-orchestrator',
    event,
    ...(sanitizeLogValue(fields) as Record<string, unknown>),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
};
