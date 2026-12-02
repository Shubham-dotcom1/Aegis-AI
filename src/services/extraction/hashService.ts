import crypto from 'crypto';

export const PIPELINE_VERSIONS = {
  engineVersion: process.env.OCR_ENGINE_VERSION || 'paddleocr-3.7.0',
  preprocessingVersion: process.env.OCR_PREPROC_VERSION || 'preproc-v1',
  schemaVersion: 'gst-schema-v1',
  promptVersion: 'gemini-prompt-v1',
};

export const sha256Hex = (input: Buffer | string): string =>
  crypto.createHash('sha256').update(input).digest('hex');

export const isValidSha256Hex = (val: unknown): val is string =>
  typeof val === 'string' && /^[a-f0-9]{64}$/i.test(val.trim());

export interface CacheKeyParts {
  orgId: string;
  contentHash: string;
  documentType: string;
  engineVersion?: string;
  preprocessingVersion?: string;
  schemaVersion?: string;
  promptVersion?: string;
}

export const buildVersionedCacheKey = (parts: CacheKeyParts): string => {
  const engine = parts.engineVersion || PIPELINE_VERSIONS.engineVersion;
  const preproc = parts.preprocessingVersion || PIPELINE_VERSIONS.preprocessingVersion;
  const schema = parts.schemaVersion || PIPELINE_VERSIONS.schemaVersion;
  const prompt = parts.promptVersion || PIPELINE_VERSIONS.promptVersion;
  return `ocr:file:${parts.orgId}:${parts.contentHash}:${parts.documentType}:${engine}:${preproc}:${schema}:${prompt}`;
};

export const normalizeInvoiceNumber = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const normalized = String(raw)
    .toUpperCase()
    .replace(/^#/, '')
    .replace(/[^A-Z0-9]/g, '');
  return normalized.length >= 2 ? normalized : null;
};
