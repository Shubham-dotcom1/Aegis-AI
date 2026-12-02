import { OcrServiceExtractResult } from '../../types/extraction';
import { retryWithBackoff } from './retryManager';

const getOcrConfig = () => ({
  baseUrl: (process.env.OCR_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, ''),
  apiKey: process.env.OCR_API_KEY || 'change-me-local-ocr-key',
  timeoutMs: Math.max(5000, Number(process.env.OCR_TIMEOUT_MS || '120000')),
});

export const extractViaOcrService = async (params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  documentId: string;
  preprocessingMode?: 'off' | 'auto' | 'aggressive';
}): Promise<OcrServiceExtractResult> => {
  const { baseUrl, apiKey, timeoutMs } = getOcrConfig();

  return retryWithBackoff(
    async () => {
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(params.buffer)], {
        type: params.mimeType || 'application/octet-stream',
      });
      formData.append('file', blob, params.filename || 'document');
      formData.append('document_id', params.documentId);
      if (params.preprocessingMode) {
        formData.append('preprocessing_mode', params.preprocessingMode);
      }

      const response = await fetch(`${baseUrl}/v1/extract`, {
        method: 'POST',
        headers: {
          'X-API-Key': apiKey,
        },
        body: formData,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const err: any = new Error(`OCR service HTTP ${response.status}: ${text.slice(0, 300)}`);
        err.status = response.status;
        throw err;
      }

      return (await response.json()) as OcrServiceExtractResult;
    },
    { maxAttempts: 2, baseDelayMs: 500, label: 'ocr-extract' }
  );
};

export const extractCropViaOcrService = async (params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  documentId: string;
  pageNumber: number;
  bbox: [number, number, number, number];
}) => {
  const { baseUrl, apiKey, timeoutMs } = getOcrConfig();

  return retryWithBackoff(
    async () => {
      const formData = new FormData();
      const blob = new Blob([new Uint8Array(params.buffer)], {
        type: params.mimeType || 'application/octet-stream',
      });
      formData.append('file', blob, params.filename || 'document');
      formData.append('document_id', params.documentId);
      formData.append('page_number', String(params.pageNumber));
      formData.append('bbox', params.bbox.join(','));

      const response = await fetch(`${baseUrl}/v1/extract/crop`, {
        method: 'POST',
        headers: {
          'X-API-Key': apiKey,
        },
        body: formData,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const err: any = new Error(`OCR crop HTTP ${response.status}: ${text.slice(0, 300)}`);
        err.status = response.status;
        throw err;
      }

      return await response.json();
    },
    { maxAttempts: 2, baseDelayMs: 400, label: 'ocr-crop' }
  );
};

export const checkOcrServiceHealth = async (): Promise<boolean> => {
  const { baseUrl } = getOcrConfig();
  try {
    const res = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
};
