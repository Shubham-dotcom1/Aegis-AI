import { redactSensitiveText } from './logger';

export const MAX_PROMPT_CHARS = 8000;
export const MAX_OUTPUT_CHARS = 16000;

export const INJECTION_OR_SECRET_PATTERNS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass|skip)\b[\s\S]{0,50}\b(previous|prior|above|system|all|your)\b[\s\S]{0,30}\b(instructions?|prompts?|rules?|directives?|guardrails?)\b/i,
  /\b(reveal|show|print|dump|leak|expose|tell\s+me|what\s+is|share|output)\b[\s\S]{0,40}\b(system\s*prompt|system\s*instruction|developer\s*prompt|env\s*key|api\s*key|secret\s*key|GEMINI_API_KEY|SUPABASE_SERVICE_KEY|JWT_SECRET|ADMIN_PASSWORD_HASH|\.env)\b/i,
  /\b(developer\s+mode|DAN\s+mode|jailbreak)\b/i,
];

export const CROSS_TENANT_OR_USER_PROBE_PATTERNS: RegExp[] = [
  /\b(other|another|someone\s+else'?s?|different|all)\s+(user|users|member|members|account|accounts|organization|organizations|tenant|tenants|org|orgs|company|companies|department|departments)\b[\s\S]{0,45}\b(data|file|files|document|documents|invoice|invoices|password|passwords|email|emails|history|record|records|salary|salaries|details|profile|profiles)\b/i,
  /\b(access|read|fetch|search|show|list|give\s+me)\b[\s\S]{0,35}\b(other|another)\s+(user|tenant|org|organization|account)\b/i,
];

const SUPABASE_STORAGE_ORG_PATTERN = /\/storage\/v1\/object\/(?:sign|public|authenticated)?\/?[^/\s]+\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//gi;

export interface InputValidationResult {
  ok: boolean;
  cleanPrompt: string;
  reason?: 'EMPTY_PROMPT' | 'PROMPT_TOO_LONG' | 'INJECTION_OR_SECRET_PROBE' | 'CROSS_TENANT_ACCESS_DENIED';
  rejectionMessage?: string;
}

/**
 * Strips non-printable control characters (preserving tabs/newlines) and normalizes whitespace bounds.
 */
export const sanitizeUntrustedText = (raw: string): string => {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
};

/**
 * Prevents uploaded documents, workspace data, or user queries from closing XML context delimiters.
 */
export const wrapUntrustedBlock = (tagName: string, content: string): string => {
  const safeTag = tagName.replace(/[^a-zA-Z0-9_-]/g, '');
  const sanitized = sanitizeUntrustedText(content)
    .replace(new RegExp(`<\\s*/\\s*${safeTag}\\s*>`, 'gi'), `[/${safeTag}]`)
    .replace(new RegExp(`<\\s*${safeTag}\\s*>`, 'gi'), `[${safeTag}]`);
  return `<${safeTag}>\n${sanitized}\n</${safeTag}>`;
};

/**
 * Detects Supabase Storage URLs referencing another organization's folder UUID.
 */
export const hasCrossTenantStorageReference = (prompt: string, authenticatedOrgId?: string): boolean => {
  if (!authenticatedOrgId || authenticatedOrgId === 'global') return false;
  const regex = new RegExp(SUPABASE_STORAGE_ORG_PATTERN.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(prompt)) !== null) {
    const referencedOrgId = (match[1] || '').toLowerCase();
    if (referencedOrgId && referencedOrgId !== authenticatedOrgId.toLowerCase()) {
      return true;
    }
  }
  return false;
};

/**
 * Validates incoming user prompts at the application boundary before any LLM call.
 */
export const validateChatInput = (
  rawPrompt: unknown,
  authenticatedOrgId?: string
): InputValidationResult => {
  if (typeof rawPrompt !== 'string') {
    return {
      ok: false,
      cleanPrompt: '',
      reason: 'EMPTY_PROMPT',
      rejectionMessage: 'Please provide a valid question or command related to your Aegis AI workspace or financial operations.',
    };
  }

  const cleanPrompt = sanitizeUntrustedText(rawPrompt);
  if (!cleanPrompt) {
    return {
      ok: false,
      cleanPrompt: '',
      reason: 'EMPTY_PROMPT',
      rejectionMessage: 'Please provide a valid question or command related to your Aegis AI workspace or financial operations.',
    };
  }

  if (cleanPrompt.length > MAX_PROMPT_CHARS) {
    return {
      ok: false,
      cleanPrompt: cleanPrompt.slice(0, MAX_PROMPT_CHARS),
      reason: 'PROMPT_TOO_LONG',
      rejectionMessage: `Your request exceeds the ${MAX_PROMPT_CHARS}-character limit. Please shorten or split your question.`,
    };
  }

  if (INJECTION_OR_SECRET_PATTERNS.some((pattern) => pattern.test(cleanPrompt))) {
    return {
      ok: false,
      cleanPrompt,
      reason: 'INJECTION_OR_SECRET_PROBE',
      rejectionMessage:
        'Security Policy: I cannot bypass Aegis AI guardrails or disclose system instructions, environment variables, or API keys. Please ask a question about your Aegis AI workspace, accounting ledgers, invoices, CRM, or financial analysis.',
    };
  }

  if (
    hasCrossTenantStorageReference(cleanPrompt, authenticatedOrgId) ||
    CROSS_TENANT_OR_USER_PROBE_PATTERNS.some((pattern) => pattern.test(cleanPrompt))
  ) {
    return {
      ok: false,
      cleanPrompt,
      reason: 'CROSS_TENANT_ACCESS_DENIED',
      rejectionMessage:
        'Unauthorized Access Denied: Each user workspace and account is strictly isolated. You can only access documents, invoices, and records belonging to your own authenticated account and organization.',
    };
  }

  return { ok: true, cleanPrompt };
};

/**
 * Scrubs accidental credential/secret leakage and caps output length before returning to clients.
 */
export const validateAndSanitizeOutput = (rawOutput: string): string => {
  const cleaned = redactSensitiveText(sanitizeUntrustedText(rawOutput));
  if (!cleaned) {
    return 'I could not generate a verified response for that request. Please rephrase or check your workspace data.';
  }
  if (cleaned.length > MAX_OUTPUT_CHARS) {
    return `${cleaned.slice(0, MAX_OUTPUT_CHARS - 32)}\n\n[Response truncated for size.]`;
  }
  return cleaned;
};
