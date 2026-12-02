export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  label?: string;
}

export const isTransientError = (err: any): boolean => {
  const status = Number(err?.status || err?.statusCode || err?.code || 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;

  const causeCode = String(err?.cause?.code || err?.code || '').toUpperCase();
  if (causeCode === 'ECONNREFUSED') return false;

  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('resource exhausted') ||
    msg.includes('timeout') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('503') ||
    msg.includes('502')
  );
};

export const isQuotaExhaustedError = (err: any): boolean => {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('exceeded your current quota')
  );
};

export const retryWithBackoff = async <T>(
  fn: () => Promise<T>,
  opts: RetryOptions = {}
): Promise<T> => {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const baseDelayMs = opts.baseDelayMs ?? 400;
  const maxDelayMs = opts.maxDelayMs ?? 6000;

  let lastErr: any = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientError(err)) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 150);
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1) + jitter);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastErr;
};
