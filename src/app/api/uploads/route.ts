import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase, storageAdmin } from '@/lib/server';
import { validateFile, extensionOf } from '@/lib/file-validation';
import { validateSources, type StoredSource } from '@/lib/assembly-input';
import { validateStoredFile } from '@/lib/stored-file-validation';
import { autodeskConfigured } from '@/lib/autodesk';
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };
export async function POST(request: NextRequest) {
  try {
    const client = await serverSupabase();
    if (!client) return NextResponse.json({ error: 'Supabase is not configured. Guest samples are available in Explore.' }, { status: 503, headers });
    const { data: { user } } = await client.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
    const body = await request.json(), admin = storageAdmin();
    if (body.action === 'reserve') {
      // The stored manifest, not subsequent client JSON, owns names, sizes and
      // placement. Preserve the original single-file API for existing clients.
      const multi = body.files !== undefined;
      const sources = validateSources(multi ? body.files : [{ name: body.filename, size: body.size }]);
      if (sources.some(s => extensionOf(s.name) === 'F3D') && !autodeskConfigured()) return NextResponse.json({ error: 'Native F3D upload needs the configured Autodesk conversion service.' }, { status: 503, headers });
      const { data: id, error } = await client.rpc('reserve_upload'); if (error) throw error;
      const base = `${user.id}/${id}`;
      const stored: StoredSource[] = sources.map((source, i) => ({ ...source, format: extensionOf(source.name), path: multi ? `${base}/sources/${i}.${extensionOf(source.name).toLowerCase()}` : `${base}/original.${extensionOf(source.name).toLowerCase()}` }));
      const { error: manifestError } = await admin.from('upload_reservations').update({ request_payload: { kind: 'model', sources: stored } }).eq('id', id).eq('user_id', user.id);
      if (manifestError) throw manifestError;
      const paths: Record<string,string> = { glb: `${base}/model.glb`, thumbnail: `${base}/thumbnail.png` };
      stored.forEach((file, i) => { paths[multi ? `source_${i}` : 'original'] = file.path; });
      const entries = [];
      for (const [key, path] of Object.entries(paths)) {
        const { data, error } = await admin.storage.from('models').createSignedUploadUrl(path); if (error) throw error;
        entries.push([key, { path, token: data.token }]);
      }
      return NextResponse.json({ id, uploads: Object.fromEntries(entries), sources: stored }, { headers });
    }
    if (body.action !== 'finalize' || !/^[a-f0-9-]{36}$/.test(body.id)) throw new Error('Invalid upload request.');
    const { data: reservation } = await admin.from('upload_reservations').select('*').eq('id', body.id).eq('user_id', user.id).eq('finalized', false).single();
    if (!reservation) throw new Error('This upload reservation is invalid or already used.');
    if (Date.now() - Date.parse(reservation.created_at) > 24 * 60 * 60 * 1000) throw new Error('This reservation expired. Prepare a new upload.');
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 140) throw new Error('Add a title of 1–140 characters.');
    if (!['private', 'unlisted', 'public'].includes(body.visibility)) throw new Error('Invalid visibility.');
    const base = `${user.id}/${body.id}`, glb = `${base}/model.glb`, thumbnail = `${base}/thumbnail.png`;
    let sources: StoredSource[];
    if (reservation.request_payload) {
      if (reservation.request_payload.kind !== 'model') throw new Error('Wrong reservation type.');
      sources = reservation.request_payload.sources;
    } else {
      // Reservations made by the previous release remain usable during rollout.
      validateFile(body.filename, body.size);
      sources = [{ ...validateSources([{ name: body.filename, size: body.size }])[0], format: extensionOf(body.filename), path: `${base}/original.${extensionOf(body.filename).toLowerCase()}` }];
    }
    for (let i = 0; i < sources.length; i += 4) {
      await Promise.all(sources.slice(i, i + 4).map(source => validateStoredFile(admin, source.path, source.format, source.size)));
    }
    await Promise.all([validateStoredFile(admin, glb, 'GLB'), validateStoredFile(admin, thumbnail, 'PNG')]);
    const { error } = await admin.from('models').insert({ id: body.id, owner_id: user.id, title: body.title.trim(), description: String(body.description ?? '').slice(0, 5000), tags: Array.isArray(body.tags) ? body.tags.slice(0, 12).map((t: unknown) => String(t).slice(0, 40)) : [], visibility: body.visibility, original_path: sources[0].path, original_format: sources.length > 1 ? 'ASSEMBLY' : sources[0].format, source_files: sources, glb_path: glb, thumbnail_path: thumbnail, file_size: sources.reduce((n,f) => n + f.size,0), tri_count: Math.max(0, Math.round(Number(body.tri_count) || 0)), part_count: Math.max(0, Math.round(Number(body.part_count) || 0)), bbox: body.bbox });
    if (error) throw error;
    await admin.from('upload_reservations').update({ finalized: true }).eq('id', body.id).eq('user_id', user.id);
    return NextResponse.json({ id: body.id }, { headers });
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : (error as { message?: string })?.message ?? 'Upload failed.' }, { status: 400, headers }); }
}
