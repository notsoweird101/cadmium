import { NextRequest, NextResponse } from 'next/server';
import { serverSupabase, storageAdmin } from '@/lib/server';
import { validateFile, validateSignature, extensionOf } from '@/lib/file-validation';
export const runtime = 'nodejs';
export async function POST(request: NextRequest) {
  try {
    const client = await serverSupabase();
    if (!client) return NextResponse.json({ error: 'Supabase is not configured. Guest samples are available in Explore.' }, { status: 503 });
    const { data: { user } } = await client.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Sign in required.' }, { status: 401 });
    const body = await request.json();
    const admin = storageAdmin();
    if (body.action === 'reserve') {
      validateFile(body.filename, body.size);
      const { data: id, error } = await client.rpc('reserve_upload'); if (error) throw error;
      const ext = extensionOf(body.filename).toLowerCase();
      const base = `${user.id}/${id}`;
      const paths = { original: `${base}/original.${ext}`, glb: `${base}/model.glb`, thumbnail: `${base}/thumbnail.png` };
      const entries = await Promise.all(Object.entries(paths).map(async ([key, path]) => { const { data, error } = await admin.storage.from('models').createSignedUploadUrl(path); if (error) throw error; return [key, { path, token: data.token }]; }));
      return NextResponse.json({ id, uploads: Object.fromEntries(entries) });
    }
    if (body.action !== 'finalize' || !/^[a-f0-9-]{36}$/.test(body.id)) throw new Error('Invalid upload request.');
    const { data: reservation } = await admin.from('upload_reservations').select('*').eq('id', body.id).eq('user_id', user.id).eq('finalized', false).single();
    if (!reservation) throw new Error('This upload reservation is invalid or already used.');
    validateFile(body.filename, body.size);
    if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 140) throw new Error('Add a title of 1–140 characters.');
    if (!['private', 'unlisted', 'public'].includes(body.visibility)) throw new Error('Invalid visibility.');
    const ext = extensionOf(body.filename), base = `${user.id}/${body.id}`;
    const original = `${base}/original.${ext.toLowerCase()}`, glb = `${base}/model.glb`, thumbnail = `${base}/thumbnail.png`;
    for (const [path, format] of [[original, ext], [glb, 'GLB']]) {
      const { data: info, error: infoError } = await admin.storage.from('models').info(path); if (infoError) throw infoError;
      const size = Number(info.metadata?.size ?? info.size); validateFile(path, size);
      if (path === original && size !== body.size) throw new Error('Uploaded file size does not match its reservation.');
      const { data } = await admin.storage.from('models').createSignedUrl(path, 60);
      if (!data) throw new Error('Upload not found.');
      const response = await fetch(data.signedUrl, { headers: { Range: 'bytes=0-65535' } });
      if (!response.ok) throw new Error('Could not validate uploaded bytes.');
      validateSignature(format, new Uint8Array(await response.arrayBuffer()).slice(0, 65536), size);
    }
    const { error } = await admin.from('models').insert({ id: body.id, owner_id: user.id, title: body.title.trim(), description: String(body.description ?? '').slice(0, 5000), tags: Array.isArray(body.tags) ? body.tags.slice(0, 12).map((t: unknown) => String(t).slice(0, 40)) : [], visibility: body.visibility, original_path: original, original_format: ext, glb_path: glb, thumbnail_path: thumbnail, file_size: body.size, tri_count: Math.max(0, Math.round(Number(body.tri_count) || 0)), part_count: Math.max(0, Math.round(Number(body.part_count) || 0)), bbox: body.bbox });
    if (error) throw error;
    await admin.from('upload_reservations').update({ finalized: true }).eq('id', body.id).eq('user_id', user.id);
    return NextResponse.json({ id: body.id });
  } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : (error as { message?: string })?.message ?? 'Upload failed.' }, { status: 400 }); }
}