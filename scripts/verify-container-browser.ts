import { chromium, expect } from '@playwright/test';
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';

// Browser checks against the built image, not the local development server.
// VERIFY_CHUNKS_DIR must be copied out of that exact container's static chunks.
async function main() {
  const root = process.env.VERIFY_CHUNKS_DIR;
  if (!root) throw new Error('Set VERIFY_CHUNKS_DIR to the tested container chunks.');
  const base = process.env.TEST_BASE_URL ?? 'http://localhost:3000';
  let workerPath = '';
  for (const file of await readdir(root, { recursive: true })) {
    if (file.endsWith('.js') && (await readFile(path.join(root, file), 'utf8')).includes('Checking file and geometry')) {
      workerPath = '/_next/static/chunks/' + file; break;
    }
  }
  assert.ok(workerPath, 'Bundled conversion worker must exist in the image');
  const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const checks: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.name));
    await page.goto(base + '/model/planetary-gearbox');
    await expect(page.locator('.part-row')).toHaveCount(10, { timeout: 45000 });
    checks.push('Planetary viewer renders 10 parts from the image');
    await page.goto(base + '/legal');
    const stl = 'solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 20 0 0\nvertex 0 20 0\nendloop\nendfacet\nendsolid triangle';
    const cases = [
      { filename: 'triangle.stl', bytes: [...new TextEncoder().encode(stl)], success: true },
      { filename: 'spur.glb', bytes: [...await readFile('public/models/spur-gear-pair.glb')], success: true },
      { filename: 'invalid.step', bytes: [...new TextEncoder().encode('not a STEP file')], success: false },
    ];
    for (const input of cases) {
      const result = await page.evaluate(({ input, workerPath }) => new Promise<{ error?: string; byteLength?: number; magic?: number[] }>((resolve, reject) => {
        const worker = new Worker(workerPath);
        const timeout = setTimeout(() => { worker.terminate(); reject(new Error('Worker timeout')); }, 90000);
        worker.onerror = () => { clearTimeout(timeout); worker.terminate(); reject(new Error('Worker could not load')); };
        worker.onmessage = ({ data }) => {
          if (data.type === 'error' || data.type === 'complete') {
            clearTimeout(timeout); worker.terminate();
            resolve(data.type === 'error' ? { error: data.message } : { byteLength: data.glb.byteLength, magic: [...new Uint8Array(data.glb).slice(0, 4)] });
          }
        };
        const buffer = new Uint8Array(input.bytes).buffer;
        worker.postMessage({ buffer, filename: input.filename, unit: input.filename.endsWith('.glb') ? 'm' : 'mm' }, [buffer]);
      }), { input, workerPath });
      if (input.success) { assert.ok(!result.error && result.byteLength! > 100); assert.deepEqual(result.magic, [103, 108, 84, 70]); }
      else assert.ok(result.error);
      checks.push(`${input.filename}: ${input.success ? 'converted to GLB in a real worker' : 'invalid input rejected'}`);
    }
    assert.deepEqual(errors, []); checks.push('No captured page errors');
    await mkdir('artifacts/verification/docker', { recursive: true });
    await writeFile('artifacts/verification/docker/browser-workers.json', JSON.stringify({ passed: true, checks }, null, 2));
    console.log(JSON.stringify({ passed: true, checks }));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
