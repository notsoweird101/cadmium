import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase, storageAdmin } from '@/lib/server';
import { validateFile, extensionOf } from '@/lib/file-validation';
import { validateSources, type StoredSource } from '@/lib/assembly-input';
import { validateStoredFile } from '@/lib/stored-file-validation';
import {uuid} from '@/lib/api-access';
export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };
export async function POST(request: NextRequest) {
  try {
    const client = await serverSupabase();
    if (!client) return NextResponse.json({ error: 'Supabase is not configured. Guest samples are available in Explore.' }, { status: 503, headers });
    const { data: { user } } = await client.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
    const profile=await client.from('profiles').select('deletion_requested_at').eq('id',user.id).single();
    if(profile.error||profile.data.deletion_requested_at)throw Error('Account is unavailable.');
    const body = await request.json(), admin = storageAdmin();
    if (body.action === 'reserve') {
      // The stored manifest, not subsequent client JSON, owns names, sizes and
      // placement. Preserve the original single-file API for existing clients.
      const multi = body.files !== undefined;
      const sources = validateSources(multi ? body.files : [{ name: body.filename, size: body.size }]);
      let revision=null;
      if(body.revisionOf){if(!uuid(body.revisionOf))throw Error('Invalid model revision.');const m=await client.from('models').select('id,version_number').eq('id',body.revisionOf).eq('owner_id',user.id).single();if(m.error)throw Error('Only the owner can upload a revision.');revision={modelId:m.data.id,expected:m.data.version_number,label:String(body.revisionLabel||'New revision').slice(0,80),notes:String(body.revisionNotes||'').slice(0,2000)};}
      const usage=await client.rpc('model_storage_usage');if(usage.error)throw Error('Cannot verify storage usage.');
      const quota=Number(process.env.STORAGE_LIMIT_BYTES||2147483648);
      if(Number(usage.data)+sources.reduce((n,s)=>n+s.size,0)>quota)throw Error('Storage limit reached. Remove unused models or contact the operator.');
      const { data: id, error } = await client.rpc('reserve_upload'); if (error) throw error;
      const base = `${user.id}/${id}`;
      const stored: StoredSource[] = sources.map((source, i) => ({ ...source, format: extensionOf(source.name), path: multi ? `${base}/sources/${i}.${extensionOf(source.name).toLowerCase()}` : `${base}/original.${extensionOf(source.name).toLowerCase()}` }));
      const { error: manifestError } = await admin.from('upload_reservations').update({ request_payload: { kind: 'model', sources: stored, revision } }).eq('id', id).eq('user_id', user.id);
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
    const usage=await client.rpc('model_storage_usage');if(usage.error)throw Error('Cannot verify storage usage.');if(Number(usage.data)>Number(process.env.STORAGE_LIMIT_BYTES||2147483648))throw Error('Storage limit exceeded, including pending files. Remove unused models or contact the operator.');
    const payload={original_path:sources[0].path,original_format:sources.length>1?'ASSEMBLY':sources[0].format,source_files:sources,glb_path:glb,thumbnail_path:thumbnail,file_size:sources.reduce((n,f)=>n+f.size,0),tri_count:Math.max(0,Math.round(Number(body.tri_count)||0)),part_count:Math.max(0,Math.round(Number(body.part_count)||0)),bbox:body.bbox};
    const revision=reservation.request_payload?.revision;
    if(revision){const result=await admin.rpc('commit_model_revision',{p_model:revision.modelId,p_owner:user.id,p_reservation:body.id,p_payload:payload,p_label:revision.label,p_notes:revision.notes,p_expected:revision.expected});if(result.error)throw Error(result.error.message);return NextResponse.json({id:revision.modelId,versionId:result.data},{headers});}
    const { error } = await admin.from('models').insert({ id: body.id, owner_id: user.id, title: body.title.trim(), description: String(body.description ?? '').slice(0, 5000), tags: Array.isArray(body.tags) ? body.tags.slice(0, 12).map((t: unknown) => String(t).slice(0, 40)) : [], visibility: body.visibility,...payload });
    if (error) throw error;
    await admin.from('upload_reservations').update({ finalized: true }).eq('id', body.id).eq('user_id', user.id);
    return NextResponse.json({ id: body.id }, { headers });
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : (error as { message?: string })?.message ?? 'Upload failed.' }, { status: 400, headers }); }
}
