import { createBrowserClient } from '@supabase/ssr';
import type { SupabaseClient } from '@supabase/supabase-js';
export const backendConfigured = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
let client: SupabaseClient | null = null;
export function supabase() {
  if (!backendConfigured) return null;
  // Match the server's TLS cookie policy when the SDK refreshes or upgrades
  // a session. The browser client must still be able to read these cookies.
  client ??= createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookieOptions: { secure: typeof window !== 'undefined' && window.location.protocol === 'https:' },
  });
  return client;
}