import crypto from 'crypto';
import path from 'path';
import { supabase } from '../config/supabase';

const MIME_EXT_MAP: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'text/csv': '.csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx'
};

export interface DeduplicatedUploadResult {
  publicUrl: string;
  storagePath: string;
  sha256: string;
  reused: boolean;
}

export const computeBufferSha256 = (buffer: Buffer): string =>
  crypto.createHash('sha256').update(buffer).digest('hex');

const resolveExtension = (originalname: string, mimeType: string): string => {
  const ext = path.extname(originalname || '').toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  return MIME_EXT_MAP[(mimeType || '').toLowerCase()] || '';
};

/**
 * Extracts the bucket-relative object key from a Supabase Storage public or signed URL.
 */
export const extractStoragePathFromUrl = (url: string, bucket: string): string | null => {
  if (!url || typeof url !== 'string') return null;
  const markers = [
    `/storage/v1/object/public/${bucket}/`,
    `/storage/v1/object/sign/${bucket}/`,
    `/storage/v1/object/${bucket}/`
  ];
  for (const marker of markers) {
    const idx = url.indexOf(marker);
    if (idx !== -1) {
      const rawKey = url.slice(idx + marker.length).split('?')[0];
      try {
        return decodeURIComponent(rawKey);
      } catch {
        return rawKey;
      }
    }
  }
  return null;
};

/**
 * Content-addressed (SHA-256) upload to Supabase Storage scoped by orgId.
 * Reuses the existing object when identical bytes are uploaded again (Odoo ir.attachment style).
 */
export const uploadDeduplicatedFile = async (params: {
  bucket: string;
  orgId: string;
  buffer: Buffer;
  originalname: string;
  mimeType: string;
}): Promise<DeduplicatedUploadResult> => {
  const { bucket, orgId, buffer, originalname, mimeType } = params;
  const sha256 = computeBufferSha256(buffer);
  const ext = resolveExtension(originalname, mimeType);
  const rawBase = path.basename(originalname || 'file', path.extname(originalname || ''));
  const safeBase = (rawBase.replace(/[^a-zA-Z0-9._-]/g, '_') || 'file').slice(0, 80);
  const fileLeaf = `${sha256}-${safeBase}${ext}`;
  const storagePath = `${orgId}/${fileLeaf}`;

  const { data: existingFiles } = await supabase.storage
    .from(bucket)
    .list(orgId, { limit: 10, search: fileLeaf });

  const alreadyExists = Array.isArray(existingFiles) && existingFiles.some((f) => f.name === fileLeaf);
  let reused = alreadyExists;

  if (!alreadyExists) {
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(storagePath, buffer, {
        contentType: mimeType,
        upsert: false
      });

    if (uploadError) {
      const msg = (uploadError.message || '').toLowerCase();
      if (msg.includes('already exists') || msg.includes('duplicate')) {
        reused = true;
      } else {
        throw new Error(`Failed to upload to Supabase Storage: ${uploadError.message}`);
      }
    }
  }

  const { data: signedData } = await supabase.storage
    .from(bucket)
    .createSignedUrl(storagePath, Math.max(60, Number(process.env.SIGNED_URL_TTL_SECONDS || '3600')));

  const { data: publicUrlData } = supabase.storage
    .from(bucket)
    .getPublicUrl(storagePath);

  return {
    publicUrl: signedData?.signedUrl || publicUrlData.publicUrl,
    storagePath,
    sha256,
    reused
  };
};

/**
 * Safely deletes an object from a Supabase Storage bucket without throwing if missing.
 */
export const removeStorageObject = async (bucket: string, storagePath: string | null): Promise<void> => {
  if (!storagePath) return;
  const { error } = await supabase.storage.from(bucket).remove([storagePath]);
  if (error) {
    console.warn(`[STORAGE CLEANUP WARNING] (${bucket}/${storagePath}):`, error.message);
  }
};

/**
 * Recursively lists all object keys in a Supabase Storage bucket.
 */
export const listAllBucketObjects = async (bucket: string, prefix = ''): Promise<string[]> => {
  const keys: string[] = [];
  let offset = 0;
  const limit = 100;

  while (true) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .list(prefix, { limit, offset });

    if (error) {
      throw new Error(`Failed to list bucket "${bucket}" at "${prefix}": ${error.message}`);
    }
    if (!data || data.length === 0) break;

    for (const item of data) {
      if (!item.name || item.name === '.emptyFolderPlaceholder') continue;
      const itemPath = prefix ? `${prefix}/${item.name}` : item.name;
      const isFolder = item.id === null || !item.metadata;
      if (isFolder) {
        const nested = await listAllBucketObjects(bucket, itemPath);
        keys.push(...nested);
      } else {
        keys.push(itemPath);
      }
    }

    if (data.length < limit) break;
    offset += limit;
  }

  return keys;
};
