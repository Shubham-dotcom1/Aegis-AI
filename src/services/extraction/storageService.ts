import crypto from 'crypto';
import path from 'path';
import { supabase } from '../../config/supabase';
import { extractStoragePathFromUrl } from '../../utils/storageHelper';

const SIGNED_READ_TTL_SECONDS = Math.max(60, Number(process.env.SIGNED_URL_TTL_SECONDS || '3600'));

export const createSignedUploadTarget = async (params: {
  bucket: 'documents' | 'invoices';
  orgId: string;
  fileHash: string;
  filename: string;
}) => {
  const safeBase = path
    .basename(params.filename || 'document')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 80);
  const objectKey = `${params.orgId}/${params.fileHash}-${safeBase}`;

  const { data: existingList } = await supabase.storage
    .from(params.bucket)
    .list(params.orgId, { limit: 5, search: `${params.fileHash}-${safeBase}` });

  const alreadyStored = Array.isArray(existingList) && existingList.some((f) => f.name === `${params.fileHash}-${safeBase}`);
  if (alreadyStored) {
    return {
      alreadyStored: true,
      bucket: params.bucket,
      objectKey,
      signedUrl: null,
      token: null,
    };
  }

  const { data, error } = await supabase.storage
    .from(params.bucket)
    .createSignedUploadUrl(objectKey);

  if (error || !data) {
    throw new Error(`Could not create signed upload URL: ${error?.message || 'Unknown error'}`);
  }

  return {
    alreadyStored: false,
    bucket: params.bucket,
    objectKey,
    signedUrl: data.signedUrl,
    token: data.token,
  };
};

export const downloadAndVerifyStorageObject = async (params: {
  bucket: 'documents' | 'invoices';
  objectKey: string;
  expectedSha256?: string;
}): Promise<{ buffer: Buffer; actualSha256: string; sizeBytes: number }> => {
  const { data, error } = await supabase.storage
    .from(params.bucket)
    .download(params.objectKey);

  if (error || !data) {
    throw new Error(`Failed to fetch object from storage: ${error?.message || 'Not found'}`);
  }

  const buffer = Buffer.from(await data.arrayBuffer());
  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  if (params.expectedSha256 && params.expectedSha256.toLowerCase() !== actualSha256) {
    throw new Error('Uploaded file SHA-256 verification mismatch.');
  }

  return { buffer, actualSha256, sizeBytes: buffer.byteLength };
};

export const resolveReadableSignedUrl = async (
  bucket: 'documents' | 'invoices',
  storageKeyOrUrl: string | null | undefined,
  ttlSeconds = SIGNED_READ_TTL_SECONDS
): Promise<string | null> => {
  if (!storageKeyOrUrl) return null;

  // Resolve bucket-relative key whether row stores clean key OR historical full URL
  const key =
    storageKeyOrUrl.startsWith('http://') || storageKeyOrUrl.startsWith('https://')
      ? extractStoragePathFromUrl(storageKeyOrUrl, bucket)
      : storageKeyOrUrl;

  if (!key) {
    return storageKeyOrUrl;
  }

  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(key, ttlSeconds);

  if (!error && data?.signedUrl) {
    return data.signedUrl;
  }

  return storageKeyOrUrl;
};
