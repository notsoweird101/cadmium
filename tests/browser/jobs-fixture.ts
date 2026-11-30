import type { Page } from '@playwright/test';
import type { Job, JobNotification } from '../../src/lib/jobs';
export const jobId = '10000000-0000-4000-8000-000000000001', modelId = '20000000-0000-4000-8000-000000000002', versionId = '30000000-0000-4000-8000-000000000003';
const userId = '40000000-0000-4000-8000-000000000004', reservationId = '50000000-0000-4000-8000-000000000005';
const origin = 'http://127.0.0.1:5187', storage = 'https://jobsfixture.storage.supabase.co/storage/v1/upload/resumable';
export async function jobsFixture(page: Page, signedIn = true) {
  const now = new Date().toISOString();
  const job: Job = { id: jobId, kind: 'model', status: 'queued', stage: 'queued', attempts: 0, max_attempts: 3, model_id: modelId, version_id: versionId, reservation_id: reservationId, created_at: now, updated_at: now, completed_at: null, expires_at: null, error_code: null };
  const notification: JobNotification = { id: '60000000-0000-4000-8000-000000000006', job_id: jobId, kind: 'model', message: 'Your model is ready to view.', read_at: null, created_at: now };
  const state = { job, notifications: [notification], enabled: true, capabilityStatus: 200, failReads: 0, jobReads: 0, downloadReads: 0, downloadStatus: 200, dropSubmissions: 0, failPatch: false, submissions: [] as Record<string, unknown>[], reservations: [] as Record<string, unknown>[], tus: [] as { method: string; bytes: number; headers: Record<string, string> }[], errors: [] as string[], external: [] as string[] };
  const user = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'fixture@example.test', user_metadata: { username: 'Fixture maker' }, app_metadata: { provider: 'email' }, created_at: now };
  if (signedIn) {
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const token = `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: userId, role: 'authenticated', exp: expires })).toString('base64url')}.fixture-signature`;
    const session = { access_token: token, refresh_token: 'fixture-refresh-not-a-secret', token_type: 'bearer', expires_in: 3600, expires_at: expires, user };
    await page.context().addCookies([{ name: 'sb-jobsfixture-auth-token', value: `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`, url: origin }]);
  }
  await page.addInitScript(() => localStorage.setItem('cadmium-diagnostics', 'off'));
  page.on('pageerror', error => state.errors.push(error.message));
  const uploads = new Map<string, { offset: number; length: number }>();
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    if (url.origin !== origin && !['jobsfixture.supabase.co', 'jobsfixture.storage.supabase.co'].includes(url.hostname)) { state.external.push(url.origin); await route.abort('blockedbyclient'); return; }
    if (url.hostname === 'jobsfixture.supabase.co' && path === '/auth/v1/user') { await route.fulfill({ json: user }); return; }
    if (url.hostname === 'jobsfixture.storage.supabase.co' && path.startsWith('/storage/v1/upload/resumable')) {
      const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, PATCH, HEAD, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'Upload-Offset, Upload-Length, Location, Tus-Resumable', 'Tus-Resumable': '1.0.0' };
      if (method === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
      const bytes = request.postDataBuffer()?.byteLength ?? 0, requestHeaders = await request.allHeaders();
      state.tus.push({ method, bytes, headers: requestHeaders });
      if (method === 'POST') {
        const location = `${storage}/fixture-${uploads.size}`, length = Number(requestHeaders['upload-length']);
        uploads.set(location, { offset: bytes, length });
        await route.fulfill({ status: 201, headers: { ...headers, Location: location, 'Upload-Offset': String(bytes) } }); return;
      }
      const upload = uploads.get(request.url());
      if (!upload) { await route.fulfill({ status: 404, headers }); return; }
      if (method === 'HEAD') { await route.fulfill({ status: 200, headers: { ...headers, 'Upload-Offset': String(upload.offset), 'Upload-Length': String(upload.length) } }); return; }
      if (method === 'PATCH') {
        if (state.failPatch) { await route.fulfill({ status: 503, headers }); return; }
        upload.offset += bytes;
        await route.fulfill({ status: 204, headers: { ...headers, 'Upload-Offset': String(upload.offset) } }); return;
      }
    }
    if (url.origin !== origin) { state.external.push(url.origin); await route.abort('blockedbyclient'); return; }
    if (path === '/api/profile') { await route.fulfill({ json: { profile: { id: userId, username: 'Fixture maker', handle: 'fixture-maker', avatar_url: null } } }); return; }
    if (path === '/api/jobs/capabilities') { await route.fulfill({ status: state.capabilityStatus, json: { enabled: state.enabled, serverFormats: ['STEP', 'STP'], resumableUploads: true } }); return; }
    if (path === '/api/notifications') { await route.fulfill({ json: { notifications: state.notifications, unread: state.notifications.filter(item => !item.read_at).length } }); return; }
    if (/^\/api\/notifications\/[^/]+\/read$/.test(path)) { state.notifications[0].read_at = now; await route.fulfill({ json: { read: true } }); return; }
    if (path === '/api/uploads') {
      const body = request.postDataJSON(); state.reservations.push(body);
      const sources = body.files as { name: string }[], targets = Object.fromEntries(sources.map((_, index) => [`source_${index}`, { path: `${userId}/${reservationId}/source_${index}.step`, token: `signed-source-${index}` }]));
      await route.fulfill({ json: { id: reservationId, uploads: targets, sources } }); return;
    }
    if (path === '/api/jobs' && method === 'POST') {
      const body = request.postDataJSON(); state.submissions.push(body); state.job.kind = body.kind;
      if (state.dropSubmissions-- > 0) { await route.abort('connectionreset'); return; }
      await route.fulfill({ status: 202, json: { job: state.job } }); return;
    }
    if (path === `/api/jobs/${jobId}/cancel`) { state.job.status = 'cancelled'; await route.fulfill({ json: { job: state.job } }); return; }
    if (path === `/api/jobs/${jobId}/download`) {
      state.downloadReads++;
      await route.fulfill({ status: state.downloadStatus, json: { url: `${origin}/__fixture_download`, filename: 'fixture-originals.zip' } }); return;
    }
    if (path === '/api/jobs' || path === `/api/jobs/${jobId}`) {
      state.jobReads++;
      if (state.failReads-- > 0) { await route.fulfill({ status: 503, json: {} }); return; }
      await route.fulfill({ json: path === '/api/jobs' ? { jobs: [state.job] } : { job: state.job } }); return;
    }
    if (path === `/api/models/${modelId}`) {
      await route.fulfill({ json: { record: { id: modelId, title: 'Fixture assembly', visibility: 'private', owner_id: userId, version_id: versionId, version_number: 2, original_format: 'STEP', bbox: [148, 148, 70] }, glbUrl: '/models/planetary-gearbox.glb', originalUrl: '/__fixture_source.step', versions: [], annotations: [], uploader: 'Fixture maker', uploaderHandle: 'fixture-maker' } }); return;
    }
    if (path.endsWith('/bookmark')) { await route.fulfill({ json: { saved: false } }); return; }
    if (path === '/api/workspace') { await route.fulfill({ json: { collections: [], recent: [], items: [], models: [], blocks: [], usageBytes: 0, limitBytes: 1073741824, notifyFollowing: false } }); return; }
    if (path.startsWith('/api/')) { await route.fulfill({ status: 404, json: { error: 'Unavailable' } }); return; }
    if (path === '/__fixture_download' || path === '/__fixture_source.step') { await route.fulfill({ body: 'fixture-only-bytes', headers: { 'Content-Disposition': 'attachment; filename="fixture-originals.zip"', 'Content-Type': 'application/octet-stream' } }); return; }
    await route.continue();
  });
  return state;
}
