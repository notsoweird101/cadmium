import { chromium, type Browser, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

// Explicit live verification: creates two temporary accounts and uploads only
// synthetic STL + the original starter STEP fixture, then removes all test data.
// No passwords, tokens, signed URLs, HARs, browser storage or traces are persisted.
const base = process.env.VERIFY_BASE_URL ?? 'http://localhost:5175';
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
const run = `${Date.now()}-${randomBytes(3).toString('hex')}`;
const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
const userIds: string[] = [];
let browser: Browser | undefined;
let activePage: Page | undefined;
const redact = (s: string) => s.replace(/https?:\/\/\S+/g, '[URL]').replace(/eyJ[A-Za-z0-9._-]+/g, '[token]').replace(/fill\("[^"]*"\)/g, 'fill("[redacted]")');
function check(name: string, condition: unknown, detail?: unknown) {
  checks.push({ name, passed: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`);
  if (!condition) throw new Error(name);
}
async function session(email: string, password: string) {
  const cookies = new Map<string, string>();
  const client = createServerClient(url, key, { cookies: { getAll: () => [...cookies].map(([name, value]) => ({ name, value })), setAll: values => values.forEach(c => cookies.set(c.name, c.value)) } });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.user) throw new Error('Temporary account sign-in failed');
  return { client, cookie: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') };
}
async function api(path: string, cookie?: string, body?: unknown) {
  const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { Origin: new URL(base).origin, 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual', signal: AbortSignal.timeout(60000) });
  return { status: response.status, body: await response.json() };
}
async function visible(page: Page, selector: string, timeout = 60000) { await page.locator(selector).waitFor({ state: 'visible', timeout }); }
async function upload(page: Page, filename: string, buffer: Buffer) {
  await page.goto(base + '/upload', { waitUntil: 'domcontentloaded' });
  await visible(page, '.sign-in-link[href="/dashboard"]');
  await visible(page, 'input[type=file]');
  await page.locator('input[type=file]').setInputFiles({ name: filename, mimeType: 'application/octet-stream', buffer });
  await visible(page, '.file-summary');
  await page.getByRole('button', { name: 'Prepare the model', exact: true }).click();
  await visible(page, '.thumbnail-result', 180000);
  await page.waitForFunction(() => { const image = document.querySelector<HTMLImageElement>('.thumbnail-result'); return image?.complete && image.naturalWidth > 0; });
  check(`${filename}: conversion and thumbnail`, await page.locator('.thumbnail-result').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0));
  const title = `CADmium verification ${run} ${filename}`;
  await page.getByLabel('Model title').fill(title);
  check(`${filename}: private default`, await page.getByLabel('Who can see it?').inputValue() === 'private');
  await page.getByRole('button', { name: 'Save your model', exact: true }).click();
  await page.waitForURL(/\/model\/[a-f0-9-]{36}$/, { timeout: 120000, waitUntil: 'domcontentloaded' });
  await visible(page, '.part-row');
  check(`${filename}: upload and GLB viewer`, await page.locator('.part-row').count() > 0);
  return page.url().split('/').pop()!;
}
async function main() {
  if (!process.argv.includes('--run-live')) throw new Error('Pass --run-live to authorize temporary live test data.');
  const credentials: { email: string; password: string; id: string }[] = [];
  for (const suffix of ['owner', 'other']) {
    const email = `cadmium-verification-${run}-${suffix}@example.com`, password = randomBytes(24).toString('base64url');
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { username: `CADmium verification ${suffix}` } });
    if (error || !data.user) throw new Error('Could not create temporary verification account');
    userIds.push(data.user.id); credentials.push({ email, password, id: data.user.id });
    const profile = await admin.from('profiles').select('id').eq('id', data.user.id).single();
    check(`${suffix}: automatic profile creation`, !profile.error && profile.data?.id === data.user.id);
  }
  const owner = await session(credentials[0].email, credentials[0].password), other = await session(credentials[1].email, credentials[1].password);
  check('Email/password sign-in for two users', true);
  const anonymous = await api('/api/uploads', undefined, { action: 'reserve', filename: 'triangle.stl', size: 100 });
  check('Anonymous upload rejected', anonymous.status === 401);
  browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage(); activePage = page; page.setDefaultTimeout(60000);
  page.on('framenavigated', frame => { if (frame === page.mainFrame() && frame.url().startsWith(base)) console.log('Browser route:', new URL(frame.url()).pathname); });
  page.on('response', async response => { if (response.url() === base + '/api/uploads' && response.status() >= 400) { try { const body = await response.json(); console.log('Upload API error:', redact(String(body.error))); } catch {} } });
  const pageErrors: string[] = []; page.on('pageerror', e => pageErrors.push(redact(e.message)));
  await page.goto(base + '/sign-in?next=/upload', { waitUntil: 'domcontentloaded' });
  await visible(page, '.auth-form button[type="submit"]:not(:disabled)');
  await page.getByLabel('Email address').fill(credentials[0].email);
  await page.getByLabel('Password', { exact: true }).fill(credentials[0].password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(base + '/upload', { timeout: 90000, waitUntil: 'domcontentloaded' });
  check('Browser sign-in preserves upload return path', true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await visible(page, '.sign-in-link[href="/dashboard"]');
  await page.getByRole('button', { name: 'Choose a file', exact: true }).waitFor();
  check('Signed-in session survives reload', !await page.getByRole('link', { name: 'Sign in to upload' }).count());

  const stl = Buffer.from('solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 20 0 0\nvertex 0 20 0\nendloop\nendfacet\nendsolid triangle');
  const step = await readFile('../04-camera-fixture/cad/camera-fixture.step');
  const records = [];
  for (const [filename, buffer] of [['triangle.stl', stl], ['camera-fixture.step', step]] as const) {
    const id = await upload(page, filename, buffer);
    const own = await api(`/api/models/${id}`, owner.cookie());
    check(`${filename}: owner can retrieve private metadata`, own.status === 200 && own.body.record.visibility === 'private');
    const original = await fetch(own.body.originalUrl); const returned = Buffer.from(await original.arrayBuffer());
    check(`${filename}: original download is byte-for-byte identical`, original.ok && createHash('sha256').update(buffer).digest('hex') === createHash('sha256').update(returned).digest('hex'));
    const glbResponse = await fetch(own.body.glbUrl); const glb = Buffer.from(await glbResponse.arrayBuffer());
    check(`${filename}: converted GLB downloads`, glbResponse.ok && glb.toString('ascii', 0, 4) === 'glTF');
    check(`${filename}: other-user API denied`, (await api(`/api/models/${id}`, other.cookie())).status === 404);
    check(`${filename}: anonymous API denied`, (await api(`/api/models/${id}`)).status === 404);
    const hiddenRow = await other.client.from('models').select('id').eq('id', id);
    check(`${filename}: direct table RLS denies other user`, !hiddenRow.error && hiddenRow.data?.length === 0);
    for (const path of [own.body.record.original_path, own.body.record.glb_path]) {
      const signed = await other.client.storage.from('models').createSignedUrl(path, 60);
      check(`${filename}: direct storage signing denied for other user`, Boolean(signed.error));
    }
    records.push(own.body.record);
  }
  await page.goto(base + '/dashboard', { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: /A little space/ }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.model-card').length === 2);
  check('Dashboard shows both uploaded files', await page.locator('.model-card').count() === 2);
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.model-card img')].every(image => image.complete && image.naturalWidth > 0));
  await page.waitForTimeout(700);
  check('Dashboard thumbnail images load', true);
  await page.screenshot({ path: 'artifacts/verification/auth-upload-dashboard.png' });
  const publicRecord = records[0];
  const change = await owner.client.from('models').update({ visibility: 'public' }).eq('id', publicRecord.id);
  check('Owner can publish model', !change.error);
  check('Guest can access public model', (await api(`/api/models/${publicRecord.id}`)).status === 200);
  const bookmark = await other.client.from('saved_models').insert({ user_id: credentials[1].id, model_id: publicRecord.id });
  check('Another user can save a public model', !bookmark.error);
  const saves = await other.client.from('saved_models').select('models(id)').eq('user_id', credentials[1].id);
  check('Saved models query returns the bookmark', !saves.error && saves.data?.length === 1);
  const unlist = await owner.client.from('models').update({ visibility: 'unlisted' }).eq('id', publicRecord.id);
  check('Owner can make model unlisted', !unlist.error);
  check('Guest with link can access unlisted model', (await api(`/api/models/${publicRecord.id}`)).status === 200);
  const list = await other.client.from('models').select('id').eq('id', publicRecord.id);
  check('Unlisted model not enumerable through tables', !list.error && list.data?.length === 0);
  const forbidden = await other.client.from('models').update({ title: 'Unauthorized' }).eq('id', records[1].id).select('id');
  check('Another user cannot edit private model', Boolean(forbidden.error) || forbidden.data?.length === 0);
  const swap = await owner.client.from('models').update({ original_path: `${credentials[0].id}/bad-path` }).eq('id', records[1].id);
  check('Client cannot swap validated asset paths', Boolean(swap.error));
  const tooBig = await api('/api/uploads', owner.cookie(), { action: 'reserve', filename: 'large.stl', size: 104857601 });
  check('Server rejects oversized uploads', tooBig.status === 400);
  const wrongExt = await api('/api/uploads', owner.cookie(), { action: 'reserve', filename: 'file.exe', size: 100 });
  check('Server rejects unsupported extensions', wrongExt.status === 400);

  const forged = Buffer.from('This is not a STEP file.');
  const reserved = await api('/api/uploads', owner.cookie(), { action: 'reserve', filename: 'forged.step', size: forged.length });
  check('Signed upload reservation', reserved.status === 200);
  const malformedGlb = await readFile('public/models/ball-bearing.glb');
  const thumbnail = await readFile('public/images/ball-bearing.png');
  for (const [kind, bytes] of [['original', forged], ['glb', malformedGlb], ['thumbnail', thumbnail]] as const) {
    const target = reserved.body.uploads[kind];
    const { error } = await owner.client.storage.from('models').uploadToSignedUrl(target.path, target.token, bytes, { contentType: kind === 'thumbnail' ? 'image/png' : 'application/octet-stream' });
    check(`Forged-file test ${kind} staging`, !error);
  }
  const finalize = await api('/api/uploads', owner.cookie(), { action: 'finalize', id: reserved.body.id, filename: 'forged.step', size: forged.length, title: 'Forged file verification', visibility: 'private' });
  check('Server rejects forged STEP contents', finalize.status === 400 && /contents do not match/.test(finalize.body.error));
  const rejected = await admin.from('models').select('id').eq('id', reserved.body.id);
  check('Rejected file never becomes a model', rejected.data?.length === 0);
  let limited = false;
  for (let i = 0; i < 11; i++) {
    const result = await api('/api/uploads', owner.cookie(), { action: 'reserve', filename: 'quota.stl', size: 100 });
    if (result.status === 400 && /limit reached/i.test(result.body.error)) { limited = true; break; }
    if (result.status !== 200) throw new Error('Unexpected rate-limit response');
  }
  check('Per-user upload quota enforced', limited);
  const ownNote = await owner.client.from('annotations').insert({ model_id: records[1].id, author_id: credentials[0].id, position: [0,0,0], normal: [0,0,1], camera_view: [8,6,10], text: 'Temporary verification note' }).select('id').single();
  check('Owner can add annotation', !ownNote.error);
  const badNote = await other.client.from('annotations').insert({ model_id: records[1].id, author_id: credentials[1].id, position: [0,0,0], camera_view: [8,6,10], text: 'Unauthorized note' });
  check('Other user cannot annotate private model', Boolean(badNote.error));

  // Admin generates a one-time link without sending email; verifies token redemption,
  // not real SMTP delivery or the user's Google account consent.
  const expectedCallback = `${process.env.NEXT_PUBLIC_SITE_URL ?? base}/auth/callback?next=%2Fupload`;
  const magic = await admin.auth.admin.generateLink({ type: 'magiclink', email: credentials[1].email, options: { redirectTo: expectedCallback } });
  if (magic.error) throw new Error('Magic-link generation failed');
  check('Supabase allows the app callback redirect', magic.data.properties.redirect_to === expectedCallback);
  const magicClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const redeemed = await magicClient.auth.verifyOtp({ token_hash: magic.data.properties.hashed_token, type: 'magiclink' });
  check('Magic-link token redemption', !redeemed.error && redeemed.data.user?.id === credentials[1].id);
  await magicClient.auth.signOut();
  await page.goto(base + '/dashboard', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.getByRole('link', { name: 'Open your workspace' }).waitFor();
  check('Browser sign-out removes workspace access', true);
  check('No browser runtime exceptions', pageErrors.length === 0, pageErrors);
}
async function cleanup() {
  await browser?.close();
  for (const id of userIds) {
    const { data: folders, error } = await admin.storage.from('models').list(id, { limit: 100 });
    if (error) { checks.push({ name: 'Cleanup storage listing', passed: false }); continue; }
    const paths: string[] = [];
    for (const folder of folders ?? []) {
      const { data: files } = await admin.storage.from('models').list(`${id}/${folder.name}`, { limit: 100 });
      for (const file of files ?? []) paths.push(`${id}/${folder.name}/${file.name}`);
    }
    if (paths.length) { const removed = await admin.storage.from('models').remove(paths); if (removed.error) { checks.push({ name: 'Cleanup test objects', passed: false }); continue; } }
    const deleted = await admin.auth.admin.deleteUser(id);
    checks.push({ name: 'Temporary account/data cleanup', passed: !deleted.error });
  }
}
(async () => {
  await mkdir('artifacts/verification', { recursive: true }); let failed = false;
  try { await main(); } catch (e) { failed = true; const message = redact(e instanceof Error ? e.message : String(e)); console.error('Verification stopped:', message); if (activePage && !activePage.isClosed()) { console.log('Stopped at path:', new URL(activePage.url()).pathname); console.log('Visible form error:', redact(await activePage.locator('.form-error').allTextContents().then(x => x.join(' ')).catch(() => 'Unavailable'))); } checks.push({ name: 'Run completed', passed: false, detail: message }); }
  finally { await cleanup(); await writeFile('artifacts/verification/live-auth-upload.json', JSON.stringify({ checkedAt: new Date().toISOString(), checks, complete: !failed && checks.every(c => c.passed), limitations: ['Google redirect configuration only; real-account consent is manual.', 'Magic-link token redemption tested; inbox delivery is not tested.'] }, null, 2)); }
  if (failed || checks.some(c => !c.passed)) process.exitCode = 1;
})();
