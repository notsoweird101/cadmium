import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase, storageAdmin } from '@/lib/server';
export const dynamic = 'force-dynamic';
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const origin = request.headers.get('origin');
    // Next's internal origin can be 0.0.0.0 behind the local server or a proxy.
    // Compare against the configured public site, not the internal bind address.
    const siteOrigin = new URL(process.env.NEXT_PUBLIC_SITE_URL ?? request.url).origin;
    if (origin && origin !== siteOrigin) return NextResponse.json({ error: 'Cross-origin deletion is not allowed.' }, { status: 403, headers });
    const { id } = await params;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return NextResponse.json({ error: 'Model not found.' }, { status: 404, headers });
    const client = await serverSupabase();
    if (!client) return NextResponse.json({ error: 'Cloud storage is not configured.' }, { status: 503, headers });
    const { data: { user } } = await client.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sign in required.' }, { status: 401, headers });
    // Ownership and immutable paths come from the database, never request JSON.
    // Capture and delete under the user's RLS before privileged file cleanup.
    const { data: record, error } = await client.from('models').delete().eq('id', id).eq('owner_id', user.id).select('original_path,glb_path,thumbnail_path,source_files').maybeSingle();
    if (error) throw error;
    if (!record) return NextResponse.json({ error: 'Model not found.' }, { status: 404, headers });
    // BEFORE DELETE trigger queued all retained revision paths atomically.
    const queued=await storageAdmin().from('maintenance_jobs').select('id,paths').eq('kind','storage').eq('subject_id',id).eq('user_id',user.id).eq('status','pending');
    const paths = [...new Set([record.original_path, record.glb_path, record.thumbnail_path, ...(record.source_files ?? []).map((f: { path: string }) => f.path),...(queued.data??[]).flatMap(j=>j.paths)].filter((path): path is string => typeof path === 'string' && path.startsWith(`${user.id}/`)))];
    // Browser storage SELECT authorization disappears with the metadata row.
    // Server-side cleanup can still remove these exact, owner-verified paths.
    let cleanupPending = false;
    try {
      if (paths.length) cleanupPending = Boolean((await storageAdmin().storage.from('models').remove(paths)).error);
    } catch { cleanupPending = true; }
    return NextResponse.json({ deleted: true, cleanupPending }, { headers });
  } catch { return NextResponse.json({ error: 'Could not delete the model. Please try again.' }, { status: 503, headers }); }
}
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return NextResponse.json({ error: 'Model not found.' }, { status: 404 });
    const client = await serverSupabase();
    if (!client) return NextResponse.json({ error: 'Cloud models are not connected. Explore the original guest samples.' }, { status: 503 });
    // The SECURITY DEFINER RPC explicitly tests auth.uid for private records.
    // It takes one UUID; unauthenticated users cannot enumerate unlisted models.
    const { data, error } = await client.rpc('get_visible_model', { model_uuid: id });
    if (error || !data?.[0]) return NextResponse.json({ error: 'Model not found, or you do not have access.' }, { status: 404 });
    let record = data[0];const admin=storageAdmin();
    const versionsResult=await admin.from('model_versions').select('id,number,label,notes,created_at,part_count,tri_count,bbox').eq('model_id',id).order('number',{ascending:false});
    const versionId=_request.nextUrl.searchParams.get('version');
    if(versionId){const v=await admin.from('model_versions').select('*').eq('model_id',id).eq('id',versionId).maybeSingle();if(v.error||!v.data)return NextResponse.json({error:'Revision not found.'},{status:404,headers:{'Cache-Control':'private, no-store'}});record={...record,...v.data,id,version_number:v.data.number,version_id:v.data.id,opening_view:v.data.number===record.version_number?record.opening_view:null};}
    else record.version_id=versionsResult.data?.[0]?.id;
    const sign = async (path: string, download = false) => { const { data, error } = await admin.storage.from('models').createSignedUrl(path, 60, download ? { download: true } : undefined); if (error) throw error; return data.signedUrl; };
    const [glbUrl, originalUrl, notes, profile, sources] = await Promise.all([sign(record.glb_path), sign(record.original_path, true), admin.from('annotations').select('*').eq('model_id', id), admin.from('profiles').select('username,handle').eq('id', record.owner_id).single(), Promise.all((record.source_files ?? []).map(async (file: { name: string; path: string }) => ({ ...file, url: await sign(file.path, true) })))]);
    return NextResponse.json({ record,versions:versionsResult.data??[], glbUrl, originalUrl, sources, annotations: notes.data ?? [], uploader: profile.data?.username ?? 'Maker', uploaderHandle: profile.data?.handle ?? null }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch { return NextResponse.json({ error: 'The file is temporarily unavailable. Please try again.' }, { status: 503 }); }
}