import 'server-only';
import { cookies, headers } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';

export async function serverSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  const jar = await cookies();
  // Next populates this from the connection or the TLS ingress. A terminating
  // ingress must replace (not append to) any inbound X-Forwarded-Proto.
  const secure = (await headers()).get('x-forwarded-proto') === 'https';
  try {
    return createServerClient(url, key, {
      // Supabase SSR shares/refreshes the session with its browser client, so
      // these cookies cannot be HttpOnly. Lax also permits OAuth/email returns.
      cookieOptions: { path: '/', sameSite: 'lax', secure, httpOnly: false },
      cookies: {
        getAll: () => jar.getAll(),
        setAll: values => {
          try {
            values.forEach(({ name, value, options }) => jar.set(name, value, options));
          } catch { /* Server components cannot refresh cookies; route handlers can. */ }
        },
      },
    });
  } catch { return null; }
}

export function storageAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (url && key) {
    try {
      return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    } catch { /* Do not disclose provider configuration. */ }
  }
  throw new Error('Service unavailable.');
}
