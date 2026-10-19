import { createClient } from '@supabase/supabase-js';
import { readFile } from 'node:fs/promises';
import { samples } from '../src/lib/catalog';
// Explicit remote write: npm exec -- tsx --env-file=.env.local scripts/seed-supabase.ts
async function seed() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Set this app\'s Supabase URL and service key. No remote writes were made.');
  const client = createClient(url, key, { auth: { persistSession: false } });
  const manifest = JSON.parse(await readFile('public/models/manifest.json', 'utf8'));
  const { data: users, error } = await client.auth.admin.listUsers(); if (error) throw error;
  let owner = users.users.find(u => u.email === 'system@cadmium.invalid');
  if (!owner) { const { data, error } = await client.auth.admin.createUser({ email: 'system@cadmium.invalid', email_confirm: true, user_metadata: { username: 'CADmium' } }); if (error) throw error; owner = data.user; }
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index], info = manifest[index];
    const id = `ca000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    const path = `${owner!.id}/${id}/model.glb`;
    const bytes = await readFile(`public/models/${sample.id}.glb`);
    const { error: uploadError } = await client.storage.from('models').upload(path, bytes, { contentType: 'model/gltf-binary', upsert: true }); if (uploadError) throw uploadError;
    const thumbnailPath = `${owner!.id}/${id}/thumbnail.png`;
    const { error: thumbnailError } = await client.storage.from('models').upload(thumbnailPath, await readFile(`public/images/${sample.id}.png`), { contentType: 'image/png', upsert: true }); if (thumbnailError) throw thumbnailError;
    const { error: modelError } = await client.from('models').upsert({ id, owner_id: owner!.id, title: sample.title, description: `${sample.description}\nOriginal CADmium sample. CC0-1.0. Educational geometry, not production CAD.`, tags: sample.tags, visibility: 'public', original_path: path, original_format: 'GLB', glb_path: path, thumbnail_path: thumbnailPath, file_size: bytes.length, tri_count: info.triangles, part_count: info.parts, bbox: info.dimensions }); if (modelError) throw modelError;
    console.log('Seeded', sample.title, id);
  }
}
seed().catch(error => { console.error(error.message); process.exitCode = 1; });