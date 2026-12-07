import { NextRequest, NextResponse } from 'next/server';
import { storageAdmin } from '@/lib/server';
import { extensionOf } from '@/lib/file-validation';
import { validateSources, type StoredSource } from '@/lib/assembly-input';
import { validateStoredFile } from '@/lib/stored-file-validation';
import { ApiRequestError, apiFailure, jsonBody, noStore, session, uuid } from '@/lib/api-access';

export const runtime = 'nodejs';

class UploadError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const respond = (body: object, status = 200) => NextResponse.json(body, { status, headers: noStore });
const allowedVisibility = new Set(['private', 'unlisted', 'public']);

function sourceInputs(raw: unknown) {
  try { return validateSources(raw); } catch (error) {
    // These are synchronously generated input-validation messages, not provider errors.
    throw new UploadError(400, error instanceof Error && error.name !== 'TypeError' ? error.message : 'Invalid upload file list.');
  }
}

function uploadCount(value: unknown, max: number) {
  const n = value ?? 0;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) throw new UploadError(400, 'Invalid model geometry metadata.');
  return n;
}

export async function POST(request: NextRequest) {
  try {
    const body = await jsonBody(request, 48 * 1024);
    const { client, user } = await session(request);
    const admin = storageAdmin();
    const quota = Number(process.env.STORAGE_LIMIT_BYTES || 2147483648);
    if (!Number.isSafeInteger(quota) || quota < 0) throw new ApiRequestError('unavailable');
    async function checkQuota(newBytes = 0) {
      const usage = await client.rpc('model_storage_usage');
      if (usage.error || !Number.isFinite(Number(usage.data))) throw new ApiRequestError('unavailable');
      if (Number(usage.data) + newBytes > quota) throw new UploadError(409, 'Storage limit reached. Remove unused models or contact support.');
    }

    if (body.action === 'reserve') {
      // Reservation owns names, sizes and placement. Keep the original single-file contract.
      const multi = body.files !== undefined;
      const sources = sourceInputs(multi ? body.files : [{ name: body.filename, size: body.size }]);
      let revision = null;
      if (body.revisionOf) {
        if (!uuid(body.revisionOf)) throw new UploadError(400, 'Invalid model revision.');
        const model = await client.from('models').select('id,version_number').eq('id', body.revisionOf).eq('owner_id', user.id).maybeSingle();
        if (model.error) throw new ApiRequestError('unavailable');
        if (!model.data) throw new UploadError(404, 'Model not found.');
        revision = {
          modelId: model.data.id, expected: model.data.version_number,
          label: (typeof body.revisionLabel === 'string' && body.revisionLabel.trim().slice(0, 80)) || 'New revision',
          notes: typeof body.revisionNotes === 'string' ? body.revisionNotes.slice(0, 2000) : '',
        };
      }
      await checkQuota(sources.reduce((sum, file) => sum + file.size, 0));
      const { data: id, error } = await client.rpc('reserve_upload');
      if (error?.message.startsWith('Upload limit reached.')) throw new UploadError(429, 'Upload limit reached. Try again later.');
      if (error || !uuid(id)) throw new ApiRequestError('unavailable');
      const base = `${user.id}/${id}`;
      const stored: StoredSource[] = sources.map((source, index) => {
        const format = extensionOf(source.name), suffix = format.toLowerCase();
        return { ...source, format, path: multi ? `${base}/sources/${index}.${suffix}` : `${base}/original.${suffix}` };
      });
      const manifest = await admin.from('upload_reservations').update({ request_payload: { kind: 'model', sources: stored, revision } }).eq('id', id).eq('user_id', user.id);
      if (manifest.error) throw new ApiRequestError('unavailable');
      const paths: [string, string][] = [['glb', `${base}/model.glb`], ['thumbnail', `${base}/thumbnail.png`],
        ...stored.map((file, i): [string, string] => [multi ? `source_${i}` : 'original', file.path])];
      const uploads: Record<string, { path: string; token: string }> = {};
      for (let index = 0; index < paths.length; index += 4) {
        await Promise.all(paths.slice(index, index + 4).map(async ([key, path]) => {
          const { data, error } = await admin.storage.from('models').createSignedUploadUrl(path);
          if (error || !data) throw new ApiRequestError('unavailable');
          uploads[key] = { path, token: data.token };
        }));
      }
      return respond({ id, uploads, sources: stored });
    }

    if (body.action !== 'finalize' || !uuid(body.id)) throw new UploadError(400, 'Invalid upload request.');
    const id = body.id.toLowerCase();
    const result = await admin.from('upload_reservations').select('created_at,finalized,request_payload,result_model_id,result_version_id').eq('id', id).eq('user_id', user.id).maybeSingle();
    if (result.error) throw new ApiRequestError('unavailable');
    const reservation = result.data;
    if (!reservation) throw new UploadError(404, 'Upload reservation not found.');
    if (reservation.result_model_id) return respond({ id: reservation.result_model_id, versionId: reservation.result_version_id });
    if (reservation.finalized || Date.now() - Date.parse(reservation.created_at) > 24 * 60 * 60 * 1000) {
      throw new UploadError(409, 'This upload reservation expired or was already used. Prepare a new upload.');
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title || title.length > 140 || title.includes('\0')) throw new UploadError(400, 'Add a title of 1–140 characters.');
    if (!allowedVisibility.has(body.visibility)) throw new UploadError(400, 'Invalid visibility.');
    if (body.bbox != null && (!Array.isArray(body.bbox) || body.bbox.length !== 3 || body.bbox.some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n) || n < 0))) {
      throw new UploadError(400, 'Invalid model dimensions.');
    }
    const triCount = uploadCount(body.tri_count, Number.MAX_SAFE_INTEGER);
    const partCount = uploadCount(body.part_count, 2147483647);
    const base = `${user.id}/${id}`, glb = `${base}/model.glb`, thumbnail = `${base}/thumbnail.png`;
    let sources: StoredSource[];
    if (reservation.request_payload) {
      if (reservation.request_payload.kind !== 'model') throw new UploadError(400, 'Wrong reservation type.');
      sources = reservation.request_payload.sources;
    } else {
      const file = sourceInputs([{ name: body.filename, size: body.size }])[0];
      const format = extensionOf(file.name);
      sources = [{ ...file, format, path: `${base}/original.${format.toLowerCase()}` }];
    }
    if (!Array.isArray(sources) || !sources.length || sources.some(file => !file.path.startsWith(`${base}/`))) throw new ApiRequestError('unavailable');
    try {
      for (let i = 0; i < sources.length; i += 4) {
        await Promise.all(sources.slice(i, i + 4).map(file => validateStoredFile(admin, file.path, file.format, file.size)));
      }
      await Promise.all([validateStoredFile(admin, glb, 'GLB'), validateStoredFile(admin, thumbnail, 'PNG')]);
    } catch { throw new UploadError(400, 'An uploaded CAD file or preview is missing or invalid. Check the files and try again.'); }
    await checkQuota();
    const saved = await admin.rpc('cadmium_finalize_upload', {
      p_reservation: id, p_owner: user.id,
      p_payload: {
        title, visibility: body.visibility,
        description: typeof body.description === 'string' ? body.description.replaceAll('\0', '').slice(0, 5000) : '',
        tags: Array.isArray(body.tags) ? body.tags.filter((tag: unknown): tag is string => typeof tag === 'string').slice(0, 12).map((tag: string) => tag.replaceAll('\0', '').slice(0, 40)) : [],
        original_path: sources[0].path, original_format: sources.length > 1 ? 'ASSEMBLY' : sources[0].format,
        source_files: sources, glb_path: glb, thumbnail_path: thumbnail,
        file_size: sources.reduce((sum, file) => sum + file.size, 0), tri_count: triCount, part_count: partCount, bbox: body.bbox ?? null,
      },
    });
    if (saved.error?.code === 'PT401') throw new ApiRequestError('signIn');
    if (saved.error?.code === 'PT404') throw new UploadError(404, 'Upload reservation not found.');
    if (saved.error?.code === 'PT409') throw new UploadError(409, 'This upload reservation expired or was already used.');
    if (saved.error?.code === 'P0001' && saved.error.message.startsWith('A newer revision was uploaded')) {
      throw new UploadError(409, 'A newer revision was uploaded. Reload the model before retrying.');
    }
    if (saved.error || !uuid(saved.data?.id)) throw new ApiRequestError('unavailable');
    return respond(saved.data);
  } catch (error) {
    if (error instanceof UploadError) return respond({ error: error.message }, error.status);
    return apiFailure(error);
  }
}
