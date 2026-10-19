import { createClient } from '@supabase/supabase-js';
import { DOMParser } from 'linkedom';
import { mkdir, writeFile } from 'node:fs/promises';

// Read-only remote preflight. No API keys, passwords, signed URLs or OAuth state
// are written to the report. Google consent/login itself requires the user.
async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  const site = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:5175';
  if (!url || !key || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Missing Supabase configuration');
  const client = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const tables = [];
  for (const table of ['profiles','models','saved_models','annotations','upload_reservations']) {
    // saved_models has a composite primary key rather than an id column.
    const check = await client.from(table).select(table === 'saved_models' ? 'user_id' : 'id').limit(0);
    tables.push({ table, ready: !check.error, status: check.status });
  }
  const { data: bucket, error: bucketError } = await client.storage.getBucket('models');
  const settingsResponse = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key }, signal: AbortSignal.timeout(15000) });
  const settings = await settingsResponse.json();
  const authorize = new URL(`${url}/auth/v1/authorize`); authorize.searchParams.set('provider','google'); authorize.searchParams.set('redirect_to',`${site}/auth/callback?next=%2Fupload`);
  const response = await fetch(authorize, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const redirect = response.headers.get('location');
  let google: Record<string, unknown> = { status: response.status, reachedGoogle: false };
  if (redirect && new URL(redirect).hostname === 'accounts.google.com') {
    const target = new URL(redirect);
    const landing = await fetch(target, { signal: AbortSignal.timeout(20000) });
    const document = new DOMParser().parseFromString(await landing.text(), 'text/html');
    document.querySelectorAll('script,style').forEach((node: Element) => node.remove());
    const text = document.body.textContent ?? '';
    const mismatch = text.includes('redirect_uri_mismatch');
    google = {
      status: response.status, reachedGoogle: true, clientIdMatchesLocal: target.searchParams.get('client_id') === process.env.GOOGLE_CLIENT_ID,
      expectedAuthorizedRedirectUri: `${url}/auth/v1/callback`, redirectUriMismatch: mismatch,
      authorizationPage: new URL(landing.url).pathname, fullLoginVerified: false,
      requiredAction: mismatch ? 'Add expectedAuthorizedRedirectUri to the Google Cloud OAuth client Authorized redirect URIs.' : 'Finish Google sign-in in a user browser to verify consent and callback.',
    };
  }
  const report = { checkedAt: new Date().toISOString(), configuredSite: site, tables, storage: { ready: !bucketError, private: bucket?.public === false, maxBytes: bucket?.file_size_limit }, providers: { email: settings.external?.email, google: settings.external?.google, emailConfirmationRequired: !settings.mailer_autoconfirm }, google };
  await mkdir('artifacts/verification', { recursive: true });
  await writeFile('artifacts/verification/auth-configuration.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
main().catch(() => { console.error('Auth configuration check did not complete. No credentials were logged.'); process.exitCode = 1; });
