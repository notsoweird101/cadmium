// Run the local app with an explicit loopback environment. Inject variables
// into the child environment, not --env-file into Next's process.execArgv:
// Next forwards its exec arguments to build workers via NODE_OPTIONS.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const task = process.argv[2];
const expectedSite = 'http://localhost:5185';
let settings;
try { settings = parseEnv(readFileSync(join(root, '.env.e2e'), 'utf8')); }
catch { throw new Error('Run node scripts/local-stack.mjs up first.'); }
if (settings.NEXT_PUBLIC_SUPABASE_URL !== 'http://127.0.0.1:54321' || settings.NEXT_PUBLIC_SITE_URL !== expectedSite) {
  throw new Error('The local runner requires the generated loopback environment.');
}
const env = { ...process.env, ...settings, CLOUDINARY_CLOUD_NAME: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '' };
const next = 'node_modules/next/dist/bin/next';
let args;
switch (task) {
  case 'build': args = [next, 'build', '--webpack']; break;
  case 'start': args = [next, 'start', '-H', '127.0.0.1', '-p', '5185']; break;
  case 'verify':
    Object.assign(env, { CADMIUM_TEST_LOCAL_REALTIME: '1', CADMIUM_TEST_LOCAL_AUTH: '1', CADMIUM_SECURITY_SMOKE: '1', TEST_BASE_URL: expectedSite });
    args = ['node_modules/@playwright/test/cli.js', 'test', 'tests/browser/realtime-live.spec.ts', 'tests/browser/account-security.spec.ts', 'tests/browser/security-headers.spec.ts', '--reporter=list', ...process.argv.slice(3)];
    break;
  default: throw new Error('Usage: node scripts/local-web.mjs build|start|verify');
}
const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
