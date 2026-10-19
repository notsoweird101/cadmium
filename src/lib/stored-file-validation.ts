import type { SupabaseClient } from '@supabase/supabase-js';
import { validateFile, validateSignature } from './file-validation';

export async function validateStoredFile(admin: SupabaseClient, path: string, format: string, expectedSize?: number) {
  const { data: info, error } = await admin.storage.from('models').info(path);
  if (error) throw new Error('An uploaded source file is missing.');
  const size = Number(info.metadata?.size ?? info.size);
  if (format === 'PNG') {
    if (!(size > 0 && size <= 5 * 1024 * 1024)) throw new Error('Thumbnail must be a PNG of at most 5 MB.');
  } else validateFile(`file.${format}`, size);
  if (expectedSize !== undefined && expectedSize !== size) throw new Error('Uploaded file size does not match its reservation.');
  const { data: signed } = await admin.storage.from('models').createSignedUrl(path, 60);
  if (!signed) throw new Error('Could not validate uploaded file.');
  const response = await fetch(signed.signedUrl, { headers: { Range: 'bytes=0-65535' }, signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body) throw new Error('Could not validate uploaded bytes.');
  // Some storage endpoints ignore Range. Consume only a bounded prefix anyway.
  const reader = response.body.getReader(); const bytes = new Uint8Array(65536); let length = 0;
  try {
    while (length < bytes.length) {
      const { done, value } = await reader.read(); if (done) break;
      const n = Math.min(value.length, bytes.length - length); bytes.set(value.subarray(0,n), length); length += n;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const header = bytes.subarray(0,length);
  if (format === 'PNG') {
    if (![137,80,78,71,13,10,26,10].every((v,i) => header[i] === v)) throw new Error('Invalid thumbnail bytes.');
  } else validateSignature(format, header, size);
  return size;
}
