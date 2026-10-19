import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReadStream, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const docker = args => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const compose = ['compose', '--env-file', '.env.docker.ci'];
const id = docker([...compose, 'ps', '-q', 'web']);
const info = JSON.parse(docker(['inspect', id]))[0];
const image = JSON.parse(docker(['image', 'inspect', 'cadmium:verify']))[0];
const checks = [];
function check(ok, label) { assert.ok(ok, label); checks.push(label); console.log('PASS ' + label); }
check(info.State.Health.Status === 'healthy', 'image health check passes');
check(info.Config.User === 'node', 'non-root image user');
check(info.HostConfig.ReadonlyRootfs, 'read-only root filesystem');
check(info.HostConfig.Init, 'Compose init enabled');
check(info.HostConfig.CapDrop.includes('ALL'), 'all Linux capabilities dropped');
check(info.HostConfig.SecurityOpt.some(v => v.startsWith('no-new-privileges')), 'no-new-privileges enabled');
check(info.HostConfig.Memory === 1073741824, 'runtime 1 GiB memory limit');
check(info.HostConfig.LogConfig.Config['max-size'] === '10m', 'bounded log rotation');
check(!info.Config.Env.some(v => v.startsWith('SUPABASE_SERVICE_ROLE_KEY=')), 'private key is a mount, not container metadata');
check(!image.Config.Env.some(v => /SUPABASE_SERVICE_ROLE_KEY|DATABASE_URL|GOOGLE_CLIENT_SECRET/.test(v)), 'image has no private environment settings');
docker([...compose, 'exec', '-T', 'web', 'node', '-e', `const fs=require('fs'); if(process.getuid()!==1000) process.exit(1); try{fs.writeFileSync('/app/should-not-write','x');process.exit(2)}catch(e){if(!['EROFS','EACCES'].includes(e.code))throw e}; fs.writeFileSync('/app/.next/cache/check','ok');fs.unlinkSync('/app/.next/cache/check');fs.writeFileSync('/tmp/check','ok');fs.unlinkSync('/tmp/check');`]);
check(true, 'writes are denied outside writable tmpfs cache/tmp');
const badSecret = spawnSync('docker', ['run', '--rm', 'cadmium:verify'], { encoding: 'utf8' });
check(badSecret.status === 1 && badSecret.stderr.includes('required'), 'missing runtime secret fails closed');
const mismatch = spawnSync('docker', ['run', '--rm', '-e', 'NEXT_PUBLIC_SITE_URL=http://localhost:9999', '-e', 'SUPABASE_SERVICE_ROLE_KEY=sb_secret_runtime_only_test', 'cadmium:verify'], { encoding: 'utf8' });
check(mismatch.status === 1 && mismatch.stderr.includes('differs'), 'runtime public-config drift fails closed');
const history = docker(['history', '--no-trunc', '--format', '{{.CreatedBy}}', 'cadmium:verify']);
check(!history.includes(process.env.SUPABASE_SERVICE_ROLE_KEY), 'image history contains no private key');
const topFiles = docker(['run', '--rm', '--entrypoint', 'node', 'cadmium:verify', '-e', "console.log(JSON.stringify(require('fs').readdirSync('/app')))"]);
const files = JSON.parse(topFiles);
check(!files.some(f => f.startsWith('.env') || ['.git', '.vercel', 'src', 'tests', 'secrets'].includes(f)), 'no source, local env or repository files in final image');
// Scan exported image layers too: a secret must never have entered a removed
// file in an intermediate final-image layer. The saved tar is not uploaded.
const archive = join(tmpdir(), `cadmium-image-${process.pid}.tar`);
try {
  docker(['save', '-o', archive, 'cadmium:verify']);
  const secret = Buffer.from(process.env.SUPABASE_SERVICE_ROLE_KEY || 'missing-secret-for-scan');
  let tail = Buffer.alloc(0), found = false;
  for await (const chunk of createReadStream(archive)) {
    const data = Buffer.concat([tail, chunk]);
    if (data.includes(secret)) found = true;
    tail = data.subarray(Math.max(0, data.length - secret.length));
  }
  check(!found, 'saved image layers contain no runtime service key');
} finally { rmSync(archive, { force: true }); }
mkdirSync('artifacts/verification/docker', { recursive: true });
writeFileSync('artifacts/verification/docker/runtime.json', JSON.stringify({ passed: true, architecture: image.Architecture, imageBytes: image.Size, checks }, null, 2));
