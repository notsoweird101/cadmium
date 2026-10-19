import { readFileSync } from 'node:fs';
import { runtimeConfig } from './config.mjs';

try {
  let baked, secret;
  try { baked = JSON.parse(readFileSync(new URL('../docker-public-config.json', import.meta.url), 'utf8')); }
  catch { throw new Error('Public image configuration is missing or invalid. Rebuild the image.'); }
  if (process.env.SUPABASE_SERVICE_ROLE_KEY_FILE) {
    try { secret = readFileSync(process.env.SUPABASE_SERVICE_ROLE_KEY_FILE, 'utf8'); }
    catch { throw new Error('The configured runtime secret file is not readable.'); }
  }
  Object.assign(process.env, runtimeConfig(process.env, baked, secret));
} catch (error) {
  console.error(`CADmium startup refused: ${error.message}`);
  process.exit(1);
}
console.log(JSON.stringify({ event: 'cadmium.start', port: Number(process.env.PORT), node: process.version }));
// Next's standalone server installs SIGTERM/SIGINT handlers that stop accepting
// connections, drain in-flight HTTP requests and close resources. Same PID.
await import('../server.js');
