import { sanitizeUntrustedText } from '../guardrails';
import { sha256Hex } from '../../services/extraction/hashService';
import { getRagConfig } from './config';

export interface DocumentPageInput {
  page_number: number;
  full_text: string;
}

export interface DocumentChunk {
  chunkIndex: number;
  pageNumber: number | null;
  sectionTitle: string | null;
  content: string;
  contentHash: string;
}

/**
 * Normalizes extracted OCR/PDF page text while keeping line breaks for heading & paragraph boundaries.
 */
export const normalizeDocumentText = (rawText: string): string => {
  return sanitizeUntrustedText(rawText)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const detectHeadingLine = (line: string): string | null => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 75 || trimmed.length < 3) return null;
  if (/^#{1,4}\s+(.+)/.test(trimmed)) {
    return trimmed.replace(/^#{1,4}\s+/, '').trim();
  }
  if (/^(\d+(\.\d+)*[.)]\s+)?[A-Z][A-Za-z0-9 &,/()-]{2,60}:?$/.test(trimmed) && !/[.?!]$/.test(trimmed)) {
    return trimmed.replace(/:$/, '').trim();
  }
  return null;
};

/**
 * Structure-aware page chunker producing ~500-700 token windows with overlap and page provenance.
 */
export const chunkDocumentPages = (
  pages: DocumentPageInput[],
  options?: { targetChars?: number; overlapChars?: number }
): DocumentChunk[] => {
  const cfg = getRagConfig();
  const targetChars = Math.max(300, options?.targetChars ?? cfg.chunkTargetChars);
  const overlapChars = Math.min(Math.floor(targetChars / 2), options?.overlapChars ?? cfg.chunkOverlapChars);

  const orderedPages = [...(pages || [])]
    .filter((p) => p && typeof p.full_text === 'string' && p.full_text.trim().length > 0)
    .sort((a, b) => Number(a.page_number || 1) - Number(b.page_number || 1));

  const chunks: DocumentChunk[] = [];
  let chunkIndex = 0;

  for (const page of orderedPages) {
    const normalized = normalizeDocumentText(page.full_text);
    if (!normalized) continue;

    const paragraphs = normalized.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    let currentSection: string | null = null;
    let buffer = '';

    const flushBuffer = () => {
      const content = buffer.trim();
      if (!content) return;
      chunks.push({
        chunkIndex,
        pageNumber: page.page_number || 1,
        sectionTitle: currentSection,
        content,
        contentHash: sha256Hex(content),
      });
      chunkIndex += 1;
    };

    for (const para of paragraphs) {
      const firstLine = para.split('\n')[0] || '';
      const detected = detectHeadingLine(firstLine);
      if (detected) {
        currentSection = detected;
      }

      if (buffer.length > 0 && buffer.length + para.length + 2 > targetChars) {
        const prevText = buffer;
        flushBuffer();
        const overlapTail = overlapChars > 0 ? prevText.slice(-overlapChars).trim() : '';
        buffer = overlapTail ? `${overlapTail}\n\n${para}` : para;
      } else {
        buffer = buffer ? `${buffer}\n\n${para}` : para;
      }

      // Handle very large single paragraphs cleanly
      while (buffer.length > targetChars * 1.35) {
        const slice = buffer.slice(0, targetChars);
        const breakAt = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'), Math.floor(targetChars * 0.7));
        const emit = buffer.slice(0, breakAt > 100 ? breakAt + 1 : targetChars).trim();
        if (emit) {
          chunks.push({
            chunkIndex,
            pageNumber: page.page_number || 1,
            sectionTitle: currentSection,
            content: emit,
            contentHash: sha256Hex(emit),
          });
          chunkIndex += 1;
        }
        const remaining = buffer.slice(emit.length).trim();
        const tail = overlapChars > 0 ? emit.slice(-overlapChars).trim() : '';
        buffer = tail && remaining ? `${tail} ${remaining}` : remaining;
      }
    }

    flushBuffer();
  }

  return chunks;
};
