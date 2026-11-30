import { cp, lstat, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

async function main() {
  const root = resolve(__dirname, '../..');
  let sandbox: string | undefined;
  let child: ChildProcess | undefined;
  let interrupted: NodeJS.Signals | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let signalFailed = false;
  const signalChild = (signal: NodeJS.Signals) => {
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        signalFailed = true;
        console.error('Could not signal the owned jobs fixture process group.');
      }
    }
  };
  const stop = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    if (!child) return;
    signalChild(signal);
    killTimer ??= setTimeout(() => signalChild('SIGKILL'), 5000);
    killTimer.unref();
  };
  const onTerm = () => stop('SIGTERM'), onInt = () => stop('SIGINT');
  process.on('SIGTERM', onTerm); process.on('SIGINT', onInt);
  try {
    sandbox = await mkdtemp(join(tmpdir(), 'cadmium-jobs-fixture-'));
    console.log(`[jobs fixture] Isolated production build: ${sandbox}`);
    for (const name of ['src', 'public', 'package.json', 'tsconfig.json', 'next.config.ts', 'next-env.d.ts']) {
      if (interrupted) return;
      await cp(join(root, name), join(sandbox, name), {
        recursive: true,
        filter: async source => {
          if (basename(source).startsWith('.env')) return false;
          if ((await lstat(source)).isSymbolicLink()) throw new Error('Fixture source copies must not contain symlinks.');
          return true;
        },
      });
    }
    if (interrupted) return;
    const home = join(sandbox, 'home'), scratch = join(sandbox, 'tmp');
    await mkdir(home, { mode: 0o700 }); await mkdir(scratch, { mode: 0o700 });
    await symlink(join(root, 'node_modules'), join(sandbox, 'node_modules'), 'dir');
    const env: NodeJS.ProcessEnv = {
      PATH: [dirname(process.execPath), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin'].join(delimiter),
      HOME: home, TMPDIR: scratch, LANG: 'C', LC_ALL: 'C', TZ: 'UTC',
      NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
      NEXT_PUBLIC_SITE_URL: 'http://127.0.0.1:5187',
      NEXT_PUBLIC_SUPABASE_URL: 'https://jobsfixture.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'fixture-public-key-not-a-credential',
    };
    const run = async (phase: 'build' | 'start', args: string[]) => {
      if (interrupted) return;
      child = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), phase, ...args], {
        cwd: sandbox, stdio: ['ignore', 'inherit', 'inherit'], detached: true, env,
      });
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          let failed = false;
          child!.once('error', () => { failed = true; });
          child!.once('close', code => failed ? reject(new Error(`Next ${phase} could not start.`)) : resolve(code));
          if (interrupted) stop(interrupted);
        });
        if (!interrupted && code !== 0) throw new Error(`Next ${phase} failed (${code ?? 'signal'}).`);
      } finally {
        // Reap lingering descendants only in this child-created process group, even on build failure.
        signalChild('SIGKILL');
        clearTimeout(killTimer); killTimer = undefined; child = undefined;
      }
    };
    await run('build', ['--webpack']);
    if (interrupted) return;
    await run('start', ['--hostname', '127.0.0.1', '--port', '5187']);
    if (!interrupted) throw new Error('Next start exited before fixture teardown.');
  } finally {
    try {
      // The copy owns all generated Next/types/cache files; never remove or rewrite the checkout.
      if (sandbox) await rm(sandbox, { recursive: true, force: true });
    } finally {
      clearTimeout(killTimer);
      process.off('SIGTERM', onTerm); process.off('SIGINT', onInt);
      if (interrupted) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
      if (signalFailed) process.exitCode = 1;
    }
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Jobs fixture failed.'); process.exitCode = 1; });
