// This module validates configuration only; never log configuration values.
export const publicKeys = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SITE_URL'];

function jwtPayload(value) {
  try { return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString()); }
  catch { return null; }
}
function httpOrigin(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute HTTP(S) origin.`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} requires HTTPS (HTTP is allowed only on loopback), with no path, credentials, query or fragment.`);
  }
}
export function validatePublic(env) {
  const config = Object.fromEntries(publicKeys.map(key => [key, env[key] ?? '']));
  for (const key of publicKeys) if (!config[key].trim()) throw new Error(`${key} is required at image build time.`);
  httpOrigin(config.NEXT_PUBLIC_SITE_URL, 'NEXT_PUBLIC_SITE_URL');
  httpOrigin(config.NEXT_PUBLIC_SUPABASE_URL, 'NEXT_PUBLIC_SUPABASE_URL');
  const key = config.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const payload = jwtPayload(key);
  if (!key.startsWith('sb_publishable_') && payload?.role !== 'anon') {
    throw new Error('NEXT_PUBLIC_SUPABASE_ANON_KEY must be an anon JWT or publishable key, NEVER a service-role/secret key.');
  }
  return config;
}
export function runtimeConfig(env, baked, secretFromFile) {
  const config = validatePublic(baked);
  for (const key of publicKeys) {
    if (env[key] && env[key] !== config[key]) throw new Error(`${key} differs from the image build. Rebuild the image; changing runtime env cannot update browser bundles.`);
  }
  if (env.SUPABASE_SERVICE_ROLE_KEY && env.SUPABASE_SERVICE_ROLE_KEY_FILE) throw new Error('Set only SUPABASE_SERVICE_ROLE_KEY or SUPABASE_SERVICE_ROLE_KEY_FILE, not both.');
  const secret = (env.SUPABASE_SERVICE_ROLE_KEY_FILE ? secretFromFile : env.SUPABASE_SERVICE_ROLE_KEY)?.trim();
  if (!secret) throw new Error('A runtime SUPABASE_SERVICE_ROLE_KEY or readable SUPABASE_SERVICE_ROLE_KEY_FILE is required.');
  const payload = jwtPayload(secret);
  if (!secret.startsWith('sb_secret_') && payload?.role !== 'service_role') throw new Error('The server credential must be a service-role JWT or Supabase secret key.');
  const anonPayload = jwtPayload(config.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  if (payload?.ref && anonPayload?.ref && payload.ref !== anonPayload.ref) throw new Error('Public and server credentials refer to different Supabase projects.');
  const port = env.PORT || '3000';
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error('PORT must be an unprivileged TCP port (1024-65535).');
  if (env.HOSTNAME && env.HOSTNAME !== '0.0.0.0') throw new Error('Container HOSTNAME must be 0.0.0.0 to accept connections.');
  return { ...config, SUPABASE_SERVICE_ROLE_KEY: secret, PORT: port, HOSTNAME: '0.0.0.0' };
}
