import assert from 'node:assert/strict';

// Read-only smoke test of an already-running image. No login, uploads or writes.
// node scripts/verify-docker-http.mjs http://localhost:3000
const base = new URL(process.argv[2] || 'http://localhost:3000').origin;
let checks = 0;
async function request(path, options = {}) {
  return fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(20000), ...options });
}
for (const path of ['/', '/explore', '/sign-in', '/upload', '/dashboard', '/model/planetary-gearbox', '/legal']) {
  const r = await request(path);
  assert.equal(r.status, 200, path);
  const html = await r.text();
  assert.match(html, /CADmium/i, path);
  assert.ok(!html.includes('Guest preview is ready.'), 'The image must include configured browser auth');
  console.log(`PASS page ${path}`); checks++;
}
const health = await request('/api/health');
assert.equal(health.status, 200); assert.match(health.headers.get('cache-control'), /no-store/);
assert.deepEqual(await health.json(), { status: 'ok', service: 'cadmium' }); checks++;
for (const path of ['/models/planetary-gearbox.glb', '/models/spur-gear-pair.glb', '/images/planetary-gearbox.png', '/cad-import.worker.js', '/occt/occt-import-js.wasm']) {
  const r = await request(path); assert.equal(r.status, 200, path);
  const bytes = new Uint8Array(await r.arrayBuffer()); assert.ok(bytes.length > 100, path);
  if (path.endsWith('.glb')) assert.equal(Buffer.from(bytes.subarray(0, 4)).toString(), 'glTF');
  if (path.endsWith('.wasm')) assert.deepEqual([...bytes.subarray(0, 4)], [0, 97, 115, 109]);
  console.log(`PASS bundled asset ${path}`); checks++;
}
const upload = await request('/api/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reserve', filename: 'test.glb', size: 100 }) });
assert.equal(upload.status, 401); checks++;
const denied = await request('/api/models/ca000000-0000-4000-8000-000000000002', { method: 'DELETE', headers: { Origin: 'https://untrusted.example' } });
assert.equal(denied.status, 403); checks++;
const callback = await request('/auth/callback?next=https%3A%2F%2Funtrusted.example', { headers: { 'X-Forwarded-Host': 'untrusted.example', 'X-Forwarded-Proto': 'http' } });
assert.equal(callback.status, 307);
const location = new URL(callback.headers.get('location'));
assert.equal(location.origin, base); assert.equal(location.pathname, '/sign-in');
assert.equal(location.searchParams.get('next'), '/dashboard'); checks++;
console.log(JSON.stringify({ base, passed: true, checks }));
