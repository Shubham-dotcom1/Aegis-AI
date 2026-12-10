import { ai } from '../config/ai';

export type AIErrorCategory =
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'TRANSIENT'
  | 'INVALID_REQUEST'
  | 'AUTH_ERROR'
  | 'EMPTY_RESPONSE'
  | 'UNKNOWN';

export class AIProviderError extends Error {
  public readonly category: AIErrorCategory;
  public readonly retryable: boolean;
  public readonly statusCode?: number;

  constructor(message: string, category: AIErrorCategory, statusCode?: number) {
    super(message);
    this.name = 'AIProviderError';
    this.category = category;
    this.statusCode = statusCode;
    this.retryable = category === 'RATE_LIMIT' || category === 'TIMEOUT' || category === 'TRANSIENT';
  }
}

export interface ProviderMessagePart {
  text?: string;
  inlineData?: { data: string; mimeType: string };
}

export interface ProviderMessage {
  role: 'user' | 'model';
  parts: ProviderMessagePart[];
}

export interface GenerateTextRequest {
  model: string;
  systemInstruction?: string;
  contents: ProviderMessage[];
  timeoutMs?: number;
  responseMimeType?: string;
}

export interface TokenUsageSummary {
  promptTokens?: number;
  candidateTokens?: number;
  totalTokens?: number;
}

export interface GenerateTextResponse {
  text: string;
  model: string;
  latencyMs: number;
  usage?: TokenUsageSummary;
}

export interface EmbedTextsRequest {
  model: string;
  texts: string[];
  outputDimensionality?: number;
  timeoutMs?: number;
}

export interface AIProvider {
  readonly name: string;
  generateText(req: GenerateTextRequest): Promise<GenerateTextResponse>;
  embedTexts?(req: EmbedTextsRequest): Promise<number[][]>;
}

export const categorizeProviderError = (err: any): AIProviderError => {
  if (err instanceof AIProviderError) return err;
  const msg = String(err?.message || err || 'Unknown AI provider error');
  const status = typeof err?.status === 'number' ? err.status : typeof err?.statusCode === 'number' ? err.statusCode : undefined;

  if (status === 429 || /\b(429|rate\s*limit|quota|resource_exhausted)\b/i.test(msg)) {
    return new AIProviderError(msg, 'RATE_LIMIT', status ?? 429);
  }
  if (status === 401 || status === 403 || /\b(api\s*key|unauthorized|permission_denied|forbidden)\b/i.test(msg)) {
    return new AIProviderError(msg, 'AUTH_ERROR', status ?? 401);
  }
  if (status === 400 || /\b(400|invalid_argument|malformed|bad\s*request)\b/i.test(msg)) {
    return new AIProviderError(msg, 'INVALID_REQUEST', status ?? 400);
  }
  if (/timeout|timed\s*out|aborted/i.test(msg)) {
    return new AIProviderError(msg, 'TIMEOUT', status ?? 504);
  }
  if (
    (status !== undefined && status >= 500) ||
    /\b(404|500|502|503|504|unavailable|overloaded|econnreset|enotfound|fetch\s*failed|network)\b/i.test(msg)
  ) {
    return new AIProviderError(msg, 'TRANSIENT', status ?? 503);
  }
  return new AIProviderError(msg, 'UNKNOWN', status);
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AIProviderError(`AI request timed out after ${timeoutMs}ms`, 'TIMEOUT', 504)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export class GeminiProvider implements AIProvider {
  public readonly name = 'gemini';

  public async generateText(req: GenerateTextRequest): Promise<GenerateTextResponse> {
    const started = Date.now();
    const timeoutMs = Math.max(5000, req.timeoutMs ?? Number(process.env.AI_REQUEST_TIMEOUT_MS || '25000'));
    const maxAttempts = 2;

    let lastErr: AIProviderError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const config: Record<string, any> = {};
        if (req.systemInstruction) config.systemInstruction = req.systemInstruction;
        if (req.responseMimeType) config.responseMimeType = req.responseMimeType;

        const response = await withTimeout(
          ai.models.generateContent({
            model: req.model,
            config: Object.keys(config).length > 0 ? config : undefined,
            contents: req.contents as any,
          }),
          timeoutMs
        );

        const text = (response?.text || '').trim();
        if (!text) {
          throw new AIProviderError('AI Engine returned an empty response.', 'EMPTY_RESPONSE', 502);
        }

        const usageMeta = (response as any)?.usageMetadata;
        const usage: TokenUsageSummary | undefined = usageMeta
          ? {
              promptTokens: usageMeta.promptTokenCount,
              candidateTokens: usageMeta.candidatesTokenCount,
              totalTokens: usageMeta.totalTokenCount,
            }
          : undefined;

        return {
          text,
          model: req.model,
          latencyMs: Date.now() - started,
          usage,
        };
      } catch (rawErr) {
        const categorized = categorizeProviderError(rawErr);
        lastErr = categorized;
        // Never retry non-retryable client/auth errors
        if (!categorized.retryable || attempt >= maxAttempts) {
          throw categorized;
        }
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }

    throw lastErr || new AIProviderError('AI Engine returned an empty response.', 'EMPTY_RESPONSE', 502);
  }

  public async embedTexts(req: EmbedTextsRequest): Promise<number[][]> {
    if (!req.texts || req.texts.length === 0) return [];
    const timeoutMs = Math.max(5000, req.timeoutMs ?? Number(process.env.AI_REQUEST_TIMEOUT_MS || '25000'));
    const maxAttempts = 2;
    let lastErr: AIProviderError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await withTimeout(
          ai.models.embedContent({
            model: req.model,
            contents: req.texts,
            config: req.outputDimensionality ? { outputDimensionality: req.outputDimensionality } : undefined,
          }),
          timeoutMs
        );

        const vectors = (response.embeddings || []).map((e) => e.values || []);
        if (vectors.length !== req.texts.length || vectors.some((v) => v.length === 0)) {
          throw new AIProviderError('Embedding response vector count mismatch.', 'EMPTY_RESPONSE', 502);
        }
        return vectors;
      } catch (rawErr) {
        const categorized = categorizeProviderError(rawErr);
        lastErr = categorized;
        if (!categorized.retryable || attempt >= maxAttempts) {
          throw categorized;
        }
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }

    throw lastErr || new AIProviderError('Failed to compute embeddings.', 'EMPTY_RESPONSE', 502);
  }
}

export const defaultAiProvider: AIProvider = new GeminiProvider();
