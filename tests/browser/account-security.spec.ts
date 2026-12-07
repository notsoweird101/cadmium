import { test, expect } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { createHmac, randomBytes } from 'node:crypto';

const authOrigin = 'http://127.0.0.1:54321';
const mailOrigin = 'http://127.0.0.1:54324';
const security = '/settings/security';
const enabled = process.env.CADMIUM_TEST_LOCAL_AUTH === '1';

test.skip(!enabled, 'Requires the loopback GoTrue + Mailpit stack and CADMIUM_TEST_LOCAL_AUTH=1.');
// Do not capture screenshots, traces, or recordings of the auth forms.
test.use({ trace: 'off', screenshot: 'off', video: 'off', viewport: { width: 390, height: 844 } });

function localOrigin(baseURL: string | undefined) {
  const url = new URL(baseURL ?? 'http://localhost:5175');
  if (!['http://localhost:5175', 'http://localhost:5185', 'http://127.0.0.1:5185'].includes(url.origin) ||
      process.env.NEXT_PUBLIC_SUPABASE_URL !== authOrigin) throw new Error('Run these auth tests only against the local stack.');
  return url.origin;
}

async function mailLink(email: string, type: string, site: string) {
  const query = new URLSearchParams({ query: `to:${email}` });
  let link: string | undefined;
  await expect.poll(async () => {
    const search = await fetch(`${mailOrigin}/api/v1/search?${query}`);
    if (!search.ok) return false;
    for (const { ID } of (await search.json() as { messages: { ID: string }[] }).messages ?? []) {
      const message = await fetch(`${mailOrigin}/api/v1/message/${encodeURIComponent(ID)}`);
      if (!message.ok) continue;
      const { HTML } = await message.json() as { HTML?: string };
      for (const entry of HTML?.matchAll(/href=["']([^"']+)["']/gi) ?? []) {
        const verify = new URL(entry[1].replace(/&amp;/g, '&'));
        const redirect = verify.searchParams.get('redirect_to');
        if (verify.origin !== authOrigin || verify.pathname !== '/auth/v1/verify' || verify.searchParams.get('type') !== type || !redirect) continue;
        const callback = new URL(redirect);
        if (callback.origin !== site || callback.pathname !== '/auth/callback') throw new Error('Email pointed at an unexpected callback.');
        link = verify.href;
        return true;
      }
    }
    return false;
  }, { timeout: 12_000, message: `Mailpit delivered a local ${type} link` }).toBe(true);
  return link!;
}

// Generate fixture codes in Node only. The application always delegates
// challenge and verification to the real GoTrue factor endpoints.
function fixtureCode(base32: string, slot: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of base32.replace(/=+$/, '')) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(value => parseInt(value, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(slot));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac.at(-1)! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('confirmation, TOTP sign-in, password recovery, factor removal, and magic link use GoTrue', async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000); // Includes up to two 30-second TOTP rollovers.
  const site = localOrigin(baseURL);
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error('Load credentials from the local stack for fixture-user cleanup.');
  const admin = createClient(authOrigin, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const email = `auth-${randomBytes(7).toString('hex')}@example.com`;
  const oldPassword = `First${randomBytes(8).toString('hex')}7`;
  const newPassword = `Changed${randomBytes(8).toString('hex')}8`;
  const signIn = `/sign-in?next=${encodeURIComponent(security)}`;
  const extra = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const other = await extra.newPage();
  let lastSlot = -1;
  let secret = '';
  async function nextCode() {
    await expect.poll(() => Math.floor(Date.now() / 30_000), { timeout: 34_000, intervals: [200, 500, 900] }).toBeGreaterThan(lastSlot);
    lastSlot = Math.floor(Date.now() / 30_000);
    return fixtureCode(secret, lastSlot);
  }

  try {
    await page.goto(site + signIn);
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Your name').fill('Auth verification');
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill('alllowercase');
    await page.getByRole('button', { name: 'Create your workspace' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('an uppercase letter');
    await page.getByLabel('Password', { exact: true }).fill(oldPassword);
    await page.getByRole('button', { name: 'Create your workspace' }).click();
    await expect(page.getByRole('status')).toContainText('Check your inbox');
    await page.goto(await mailLink(email, 'signup', site));
    await expect(page).toHaveURL(url => url.pathname === security);
    await expect(page.getByText('AAL1 · Signed in')).toBeVisible();

    await page.getByLabel('New authenticator name').fill('Test phone');
    await page.getByRole('button', { name: 'Add an authenticator' }).click();
    const qr = page.getByRole('img', { name: 'Authenticator setup QR code' });
    await expect(qr).toBeVisible();
    expect(await qr.evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
    secret = await page.locator('code').textContent() ?? '';
    if (!/^[A-Z2-7]+=*$/.test(secret)) throw new Error('Missing provider TOTP setup key.');
    await page.getByLabel('Authenticator code').fill(await nextCode());
    await page.getByRole('button', { name: 'Verify and enable' }).click();
    await expect(page.getByText('AAL2 · Two factors verified')).toBeVisible();

    await other.goto(site + signIn);
    await other.getByLabel('Email address').fill(email);
    await other.getByLabel('Password', { exact: true }).fill(oldPassword);
    await other.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(other.getByRole('heading', { name: 'Verify your sign-in.' })).toBeVisible();
    await other.goto(site + security);
    await expect(other.getByText('AAL1 · Signed in')).toBeVisible();
    await other.getByLabel('Authenticator code').fill(await nextCode());
    await other.getByRole('button', { name: 'Verify this session' }).click();
    await expect(other.getByText('AAL2 · Two factors verified')).toBeVisible();
    await other.getByRole('button', { name: 'Sign out other sessions' }).click();
    await other.getByRole('button', { name: 'Confirm sign-out' }).click();
    await expect(other.getByText('Other sessions were signed out.')).toBeVisible();

    await page.context().clearCookies();
    await page.goto(site + '/sign-in');
    await page.getByRole('button', { name: 'Forgot password?' }).click();
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByRole('status')).toContainText('If an account matches');
    await page.goto(await mailLink(email, 'recovery', site));
    await expect(page).toHaveURL(url => url.pathname === '/auth/reset-password');
    await expect(page.getByRole('heading', { name: 'Verify with your authenticator' })).toBeVisible();
    await page.getByLabel('Authenticator code').fill(await nextCode());
    await page.getByRole('button', { name: 'Verify and continue' }).click();
    await page.getByLabel('New password', { exact: true }).fill(newPassword);
    await page.getByLabel('Confirm new password').fill(newPassword);
    await page.getByRole('button', { name: 'Save new password' }).click();
    await expect(page.getByText('Your password was updated.')).toBeVisible();
    await page.goto(site + '/auth/reset-password');
    await expect(page.getByText('This reset link is missing or has expired.')).toBeVisible();
    await page.goto(site + security);
    await page.getByRole('button', { name: 'Remove Test phone' }).click();
    await page.getByRole('button', { name: 'Confirm removal' }).click();
    await expect(page.getByText('No authenticator app is verified.')).toBeVisible();
    await expect(page.getByText('AAL1 · Signed in')).toBeVisible();

    await page.context().clearCookies();
    await page.goto(site + signIn);
    await page.getByLabel('Email address').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(oldPassword);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Invalid login credentials');
    await page.getByLabel('Password', { exact: true }).fill(newPassword);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === security);
    await page.context().clearCookies();
    await page.goto(site + signIn);
    await page.getByRole('button', { name: 'Magic link' }).click();
    await page.getByLabel('Email address').fill(email);
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
    await page.goto(await mailLink(email, 'magiclink', site));
    await expect(page).toHaveURL(url => url.pathname === security);
  } finally {
    await page.goto('about:blank').catch(() => {});
    await extra.close().catch(() => {});
    const users = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    const user = users.data?.users.find(account => account.email === email);
    if (user) await admin.auth.admin.deleteUser(user.id);
  }
});

test('Google starts provider PKCE with a same-origin callback', async ({ page, baseURL }) => {
  const site = localOrigin(baseURL);
  // Only exercise local GoTrue. Block every outbound browser request, including
  // the Google consent navigation; real OAuth credentials are not configured.
  await page.route('**/*', route => {
    const origin = new URL(route.request().url()).origin;
    return origin === site || origin === authOrigin ? route.continue() : route.abort();
  });
  await page.goto(`${site}/sign-in?next=/upload`);
  const pending = page.waitForResponse(response => response.url().startsWith(`${authOrigin}/auth/v1/authorize?`));
  await page.getByRole('button', { name: 'Continue with Google' }).click();
  const response = await pending;
  const request = new URL(response.url());
  expect(request.searchParams.get('provider')).toBe('google');
  expect(request.searchParams.get('code_challenge_method')).toBe('s256');
  const redirect = new URL(request.searchParams.get('redirect_to')!);
  expect(redirect.origin).toBe(site);
  expect(redirect.pathname).toBe('/auth/callback');
  expect(redirect.searchParams.get('next')).toBe('/upload');
  expect(response.status()).toBe(302);
  expect(new URL(response.headers().location).hostname).toBe('accounts.google.com');
});
