import { expect, test } from '@playwright/test';

// Opt in against an isolated, unconfigured next start with the dynamic root
// layout. The normal suite can also be run against deployed environments.
const base = new URL(process.env.TEST_BASE_URL ?? 'http://localhost:5175');
test.skip(process.env.CADMIUM_SECURITY_SMOKE !== '1' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Requires an isolated compiled loopback guest app');

function scriptNonce(policy: string | undefined) {
  return /(?:^|; )script-src [^;]*'nonce-([^']+)'/.exec(policy ?? '')?.[1];
}

test('sends a unique production nonce on the HTML scripts and the enforced policy', async ({ request }) => {
  const nonces: string[] = [];
  for (const path of ['/', '/', '/explore', '/sign-in']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    const policy = response.headers()['content-security-policy'];
    const nonce = scriptNonce(policy);
    expect(nonce).toBeTruthy();
    nonces.push(nonce!);
    const html = await response.text();
    const scripts = html.match(/<script(?=\s|>)[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(1);
    expect(scripts.every(script => script.includes(`nonce="${nonce}"`))).toBe(true);
    expect(policy).toContain("'strict-dynamic'");
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy?.split(';').find(directive => directive.trim().startsWith('script-src '))).not.toContain("'unsafe-inline'");
    expect(response.headers()['cache-control']).toContain('no-store');
  }
  expect(new Set(nonces).size).toBe(nonces.length);
});

test('sends security headers on the wire and rejects cookie writes outside the site origin', async ({ request }) => {
  const plain = await request.get('/explore');
  expect(plain.headers()).toMatchObject({
    'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
  });
  if (base.protocol === 'http:') expect(plain.headers()['strict-transport-security']).toBeUndefined();
  const tlsIngress = await request.get('/explore', { headers: { 'x-forwarded-proto': 'https' } });
  expect(tlsIngress.headers()['strict-transport-security']).toBe('max-age=31536000');
  for (const path of ['/sign-in', '/auth/callback', '/auth/reset-password', '/settings/security']) {
    const auth = await request.get(path, { maxRedirects: 0 });
    expect(auth.headers()['referrer-policy']).toBe('no-referrer');
    expect(auth.headers()['cache-control']).toContain('no-store');
  }
  for (const origin of [undefined, 'http://foreign.example', 'null']) {
    const res = await request.patch('/api/profile', { headers: { Cookie: 'fixture=value', ...(origin ? { Origin: origin } : {}) } });
    expect(res.status()).toBe(403);
    expect(res.headers()['cache-control']).toContain('no-store');
  }
  const local = await request.patch('/api/profile', { headers: { Cookie: 'fixture=value', Origin: base.origin } });
  expect(local.status()).toBe(401); // Passed proxy; the dummy cookie does not authenticate.
  expect(local.headers()['cache-control']).toContain('no-store');
  const worker = await request.get('/cad-import.worker.js');
  expect(worker.headers()['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval';");
  const retired = await request.post('/api/conversions/f3d');
  expect(retired.status()).toBe(410); // No cookies, so the route's normal response is preserved.
  const ops = await request.post('/api/operations', { headers: { Authorization: 'Bearer deliberately-invalid' } });
  expect(ops.status()).toBe(401); // The bearer check, not CSRF, rejects it.
  expect(ops.headers()['cache-control']).toContain('no-store');
});

test('hydrates and renders WebGL under the policy, with blob WASM workers permitted', async ({ page }) => {
  test.setTimeout(120_000);
  const violations: string[] = [];
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error' && /content security policy/i.test(message.text())) violations.push(message.text());
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 900, height: 650 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Exercise a hydrated control without the landing story's continuous render
  // loop competing with the software WebGL viewer on a shared CI host.
  await page.goto('/explore', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.model-card')).toHaveCount(6);
  await page.getByRole('button', { name: 'Toggle color theme', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  const workerResult = await page.evaluate(async () => {
    const contents = `WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => postMessage('wasm ready'), e => postMessage(e.name));`;
    const url = URL.createObjectURL(new Blob([contents], { type: 'text/javascript' }));
    const worker = new Worker(url);
    try {
      return await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Worker WASM timed out')), 10_000);
        worker.onmessage = event => { clearTimeout(timeout); resolve(event.data); };
        worker.onerror = () => { clearTimeout(timeout); reject(new Error('Could not run blob worker')); };
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });
  expect(workerResult).toBe('wasm ready');
  await page.goto('/model/spur-gear-pair', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.part-row')).toHaveCount(4, { timeout: 45_000 });
  await expect(page.locator('.viewer-canvas-wrap canvas')).toBeVisible();
  expect(violations).toEqual([]);
  expect(errors).toEqual([]);
});

test('the served CSP permits a nonced script but blocks an unsigned inline script', async ({ page }) => {
  const response = await page.request.get('/explore');
  const policy = response.headers()['content-security-policy'];
  const nonce = scriptNonce(policy);
  expect(nonce).toMatch(/^[A-Za-z0-9+/=]+$/);
  // Use parser-inserted scripts, not Chrome DevTools' evaluation context.
  await page.route('**/__csp_probe', route => route.fulfill({
    contentType: 'text/html', headers: { 'content-security-policy': policy },
    body: `<!doctype html><script>document.documentElement.dataset.unsigned='ran'</script>
      <script nonce="${nonce}">document.documentElement.dataset.signed='ran'</script>`,
  }));
  await page.goto('/__csp_probe');
  await expect(page.locator('html')).toHaveAttribute('data-signed', 'ran');
  await expect(page.locator('html')).not.toHaveAttribute('data-unsigned', 'ran');
});
