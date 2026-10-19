import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { chromium, expect, type Browser } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

// Explicit live integration test, never run at application startup or during build.
// Creates two disposable users and one fixture model. Finally removes only its own
// generated users/files. Reports contain check labels, never sessions or secrets.
const baseURL = process.env.TEST_BASE_URL ?? 'http://localhost:5175';
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const options = { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, signal: AbortSignal.timeout(30000) }) } };
const admin = createClient(url, serviceKey, options);
const guest = createClient(url, anonKey, options);
const report: { at: string; baseURL: string; checks: string[]; cleanup: string[]; passed: boolean; failure?: string } = { at: new Date().toISOString(), baseURL, checks: [], cleanup: [], passed: false };
const users: string[] = [], paths: string[] = [];
const sensitive = [serviceKey, anonKey, process.env.DATABASE_URL, process.env.GOOGLE_CLIENT_SECRET].filter((v): v is string => Boolean(v));
let browser: Browser | undefined;
let stage = 'initialization';
function check(ok: unknown, label: string): asserts ok {
  stage = label;
  if (!ok) throw new Error(label);
  report.checks.push(label); console.log(`PASS ${label}`);
}
async function account(label: string) {
  stage = `create disposable ${label}`;
  const email = `cadmium-verification-${label}-${randomUUID()}@cadmium.invalid`;
  const password = randomBytes(32).toString('base64url');
  sensitive.push(email, password);
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { username: `CADmium verification ${label}` } });
  check(!error && data.user, `${label}: confirmed disposable account created`);
  users.push(data.user.id);
  const jar = new Map<string, string>();
  const client = createServerClient(url, anonKey, { ...options, cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: values => values.forEach(({ name, value }) => jar.set(name, value)) } });
  const login = await client.auth.signInWithPassword({ email, password });
  check(!login.error && login.data.user, `${label}: real password authentication`);
  const profile = await client.from('profiles').select('id').eq('id', data.user.id).single();
  check(!profile.error, `${label}: profile trigger populated the workspace`);
  return { id: data.user.id, email, password, client, cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
}
async function request(path: string, cookie = '', body?: unknown, method = body ? 'POST' : 'GET') {
  const response = await fetch(`${baseURL}${path}`, { method, headers: { Cookie: cookie, ...(method !== 'GET' ? { Origin: new URL(baseURL).origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(45000) });
  return { response, data: await response.json() };
}
async function main() {
  const a = await account('owner'), b = await account('other');
  const bytes = await readFile('public/models/spur-gear-pair.glb');
  const thumb = await readFile('public/images/spur-gear-pair.png');
  check((await request('/api/uploads', '', { action: 'reserve', filename: 'fixture.glb', size: bytes.length })).response.status === 401, 'Anonymous uploads are refused');
  const reservation = await request('/api/uploads', a.cookie(), { action: 'reserve', filename: 'fixture.glb', size: bytes.length });
  check(reservation.response.ok && reservation.data.id, 'Owner reserves an upload through the real application API');
  const id: string = reservation.data.id;
  for (const key of ['original', 'glb', 'thumbnail']) {
    const upload = reservation.data.uploads[key]; paths.push(upload.path);
    const result = await a.client.storage.from('models').uploadToSignedUrl(upload.path, upload.token, key === 'thumbnail' ? thumb : bytes, { contentType: key === 'thumbnail' ? 'image/png' : 'model/gltf-binary' });
    check(!result.error, `Signed ${key} upload succeeds`);
  }
  const finalizeBody = { action: 'finalize', id, filename: 'fixture.glb', size: bytes.length, title: 'Temporary CADmium verification model', description: 'Automatically removed after verification.', tags: ['Verification'], visibility: 'private', tri_count: 1, part_count: 4, bbox: [160, 86, 38] };
  check(!(await request('/api/uploads', b.cookie(), finalizeBody)).response.ok, 'Other account cannot finalize the owner reservation');
  check((await request('/api/uploads', a.cookie(), finalizeBody)).response.ok, 'Owner finalizes signature-validated original and GLB');
  check(!(await request('/api/uploads', a.cookie(), finalizeBody)).response.ok, 'A finalized reservation cannot be reused');
  const endpoint = `/api/models/${id}`;
  check((await request(endpoint, '', undefined, 'DELETE')).response.status === 401, 'Anonymous model deletion is refused');
  check((await request(endpoint, b.cookie(), undefined, 'DELETE')).response.status === 404, 'Other account cannot delete the owner model or files');
  const crossOrigin = await fetch(`${baseURL}${endpoint}`, { method: 'DELETE', headers: { Cookie: a.cookie(), Origin: 'https://untrusted.example' } });
  check(crossOrigin.status === 403, 'Cross-origin deletion is rejected even with owner cookies');
  const ownerView = await request(endpoint, a.cookie());
  check(ownerView.response.ok && ownerView.data.record.visibility === 'private', 'Owner can open a private model');
  check(ownerView.response.headers.get('cache-control') === 'private, no-store', 'Model response is not publicly cached');
  check((await fetch(ownerView.data.glbUrl)).ok && (await fetch(ownerView.data.originalUrl)).ok, 'Owner signed GLB and original downloads succeed');
  for (const [label, client, cookie] of [['Anonymous', guest, ''], ['Other account', b.client, b.cookie()]] as const) {
    const rows = await client.from('models').select('id').eq('id', id);
    check(!rows.error && rows.data.length === 0, `${label}: private model is absent from direct SELECT`);
    const rpc = await client.rpc('get_visible_model', { model_uuid: id });
    check(!rpc.error && rpc.data.length === 0, `${label}: private exact-ID RPC returns no records`);
    check((await request(endpoint, cookie)).response.status === 404, `${label}: private model API returns not-found`);
    for (const path of paths.slice(0, 2)) {
      const signed = await client.storage.from('models').createSignedUrl(path, 60);
      check(Boolean(signed.error), `${label}: private ${path.endsWith('model.glb') ? 'GLB' : 'original'} cannot be signed`);
      const download = await client.storage.from('models').download(path);
      check(Boolean(download.error), `${label}: private ${path.endsWith('model.glb') ? 'GLB' : 'original'} cannot be downloaded directly`);
    }
  }
  const immutable = await a.client.from('models').update({ glb_path: `${a.id}/forged/model.glb` }).eq('id', id);
  check(Boolean(immutable.error), 'Owner cannot rewrite immutable model asset paths');
  const forbiddenUpload = await b.client.storage.from('models').upload(`${b.id}/bypass.glb`, bytes);
  check(Boolean(forbiddenUpload.error), 'Direct storage upload cannot bypass reservations');
  const note = { model_id: id, author_id: a.id, position: [0, 0, 0], camera_view: { position: [1, 1, 1] }, text: 'Temporary verification annotation' };
  const inserted = await a.client.from('annotations').insert(note).select('id').single();
  check(!inserted.error, 'Owner can add an annotation');
  const outsiderNote = await b.client.from('annotations').insert({ ...note, author_id: b.id });
  check(Boolean(outsiderNote.error), 'Other account cannot annotate a private model');
  check(!(await a.client.from('models').update({ visibility: 'unlisted' }).eq('id', id)).error, 'Owner can set unlisted visibility');
  for (const [label, client] of [['Anonymous', guest], ['Other account', b.client]] as const) {
    const list = await client.from('models').select('id').eq('id', id);
    check(!list.error && list.data.length === 0, `${label}: unlisted model cannot be enumerated`);
    const rpc = await client.rpc('get_visible_model', { model_uuid: id });
    check(!rpc.error && rpc.data.length === 1, `${label}: known unlisted UUID is authorized`);
  }
  const unlisted = await request(endpoint);
  check(unlisted.response.ok && (await fetch(unlisted.data.glbUrl)).ok, 'Known unlisted share link yields a downloadable model');
  check(!(await a.client.from('models').update({ visibility: 'public' }).eq('id', id)).error, 'Owner can publish a model');
  const publicRows = await guest.from('models').select('id').eq('id', id);
  check(!publicRows.error && publicRows.data.length === 1, 'Public model appears in anonymous SELECT');
  check(!(await b.client.from('saved_models').insert({ user_id: b.id, model_id: id })).error, 'Other account can save a public model');
  const saveLeak = await a.client.from('saved_models').select('model_id').eq('user_id', b.id);
  check(!saveLeak.error && saveLeak.data.length === 0, 'Saved collections stay private to their owner');
  check(!(await b.client.from('saved_models').delete().eq('user_id', b.id).eq('model_id', id)).error, 'Saved model can be removed');
  // Confirm login, saving seeded samples, and sign-out in a real browser, no trace/HAR.
  stage = 'browser sign-in';
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(30000);
  const pageErrors: string[] = []; page.on('pageerror', e => pageErrors.push(e.name));
  await page.goto(`${baseURL}/sign-in?next=/dashboard`);
  await page.getByLabel('Email address').fill(a.email); await page.getByLabel('Password', { exact: true }).fill(a.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30000 });
  await expect(page.getByRole('heading', { name: 'A little space. All yours.' })).toBeVisible({ timeout: 30000 });
  check(true, 'Browser password login opens the real dashboard');
  stage = 'browser sample model load';
  await page.goto(`${baseURL}/model/spur-gear-pair`);
  await expect(page.locator('.part-row')).toHaveCount(4, { timeout: 45000 });
  stage = 'browser sample Save persistence';
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(async () => (await a.client.from('saved_models').select('model_id').eq('user_id', a.id)).data?.length, { timeout: 15000 }).toBe(1);
  stage = 'browser saved-model dashboard';
  await page.goto(`${baseURL}/dashboard`); await page.getByRole('button', { name: 'Saved models', exact: true }).click();
  await expect(page.locator('.model-card')).toHaveCount(1, { timeout: 30000 });
  await expect(page.locator('.model-card')).toBeVisible();
  await page.waitForTimeout(600); // Let the card entry animation complete before capture.
  check(true, 'Browser sample Save persists and appears in Saved models');
  await page.screenshot({ path: 'artifacts/verification/supabase/authenticated-workspace.png' });
  await page.getByRole('button', { name: 'Sign out', exact: false }).click();
  await expect(page.getByRole('link', { name: 'Open your workspace' })).toBeVisible({ timeout: 30000 });
  check(true, 'Browser sign-out returns to the guest workspace');
  check(pageErrors.length === 0, 'Authenticated browser flow has no page errors');
  // Browser signOut is global: it invalidates this account's SDK session too.
  // Reauthenticate rather than attempting the remaining owner operations logged out.
  check(!(await a.client.auth.signInWithPassword({ email: a.email, password: a.password })).error, 'Owner reauthenticates after global browser sign-out');
  check(!(await a.client.from('models').update({ visibility: 'private' }).eq('id', id)).error, 'Owner can make a published model private again');
  check((await request(endpoint)).response.status === 404, 'Revoked model no longer issues anonymous signed URLs');
  // There is already one reservation for this account. The next nine reach quota.
  for (let i = 0; i < 9; i++) check(!(await a.client.rpc('reserve_upload')).error, `Upload quota permits reservation ${i + 2} of 10`);
  check(Boolean((await a.client.rpc('reserve_upload')).error), 'Upload quota rejects the eleventh reservation');
  stage = 'browser model deletion';
  await page.goto(`${baseURL}/sign-in?next=/dashboard`);
  await page.getByLabel('Email address').fill(a.email); await page.getByLabel('Password', { exact: true }).fill(a.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30000 });
  await page.getByRole('button', { name: 'Delete Temporary CADmium verification model', exact: true }).click();
  const deleteResponse = page.waitForResponse(r => r.url().endsWith(endpoint) && r.request().method() === 'DELETE');
  await page.getByRole('dialog', { name: 'Delete model' }).getByRole('button', { name: 'Delete model', exact: true }).click();
  const deletion = await deleteResponse, deleted = await deletion.json();
  check(deletion.ok() && deleted.deleted && !deleted.cleanupPending, 'Browser Delete removes model metadata and all stored assets');
  await expect(page.locator('.model-card')).toHaveCount(0);
  check((await request(endpoint, a.cookie())).response.status === 404, 'Deleted model is no longer available through API');
  for (const path of paths) check(Boolean((await admin.storage.from('models').info(path)).error), `Deleted ${path.split('/').at(-1)} no longer exists in storage`);
  await browser.close(); browser = undefined;
  report.passed = true;
}
async function cleanup() {
  await browser?.close().catch(() => {});
  if (paths.length) {
    const result = await admin.storage.from('models').remove(paths);
    if (result.error) { report.passed = false; report.cleanup.push('FAILED fixture file cleanup'); }
    else report.cleanup.push('Fixture storage files removed');
  }
  for (const id of users) {
    const result = await admin.auth.admin.deleteUser(id);
    if (result.error) { report.passed = false; report.cleanup.push('FAILED disposable user cleanup'); }
    else report.cleanup.push('Disposable user and cascading records removed');
  }
  await mkdir('artifacts/verification/supabase', { recursive: true });
  await writeFile('artifacts/verification/supabase/live-results.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, cleanup: report.cleanup, failure: report.failure }));
  if (!report.passed) process.exitCode = 1;
}
mkdir('artifacts/verification/supabase', { recursive: true })
  .then(main)
  .catch(error => {
    let message = String(error?.message ?? 'Unknown failure');
    for (const value of sensitive) message = message.replaceAll(value, '[redacted]');
    message = message.replace(/(?:access_token|refresh_token|token)=[^&\s]+/g, 'token=[redacted]');
    report.failure = `${stage}: ${message.slice(0, 1600)}`;
    console.error(`FAILED ${report.failure}`);
  })
  .finally(cleanup);
