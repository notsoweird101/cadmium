import { chromium } from '@playwright/test';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
async function main() {
  const root = '.next/static/chunks';
  const files = await readdir(root); let workerPath = '';
  for (const file of files.filter(f => f.endsWith('.js'))) { if ((await readFile(`${root}/${file}`, 'utf8')).includes('Checking file and geometry')) { workerPath = `/_next/static/chunks/${file}`; break; } }
  if (!workerPath) throw new Error('Build the production conversion worker first.');
  const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage(); await page.goto(process.env.VERIFY_URL ?? 'http://localhost:5176/legal');
    const stl = 'solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 20 0 0\nvertex 0 20 0\nendloop\nendfacet\nendsolid triangle';
    const cases = [ { filename: 'triangle.stl', bytes: [...new TextEncoder().encode(stl)] }, { filename: 'camera-fixture.step', bytes: [...await readFile('../04-camera-fixture/cad/camera-fixture.step')] }, { filename: 'invalid.step', bytes: [...new TextEncoder().encode('not a CAD file')] } ];
    const report = [];
    for (const input of cases) {
      const result = await page.evaluate(({ input, workerPath }) => new Promise<any>((resolve, reject) => {
        const worker = new Worker(workerPath); const stages: string[] = [];
        const timeout = setTimeout(() => { worker.terminate(); reject(new Error('Conversion timeout')); }, 90000);
        worker.onerror = e => { clearTimeout(timeout); worker.terminate(); reject(new Error(e.message)); };
        worker.onmessage = e => { const d = e.data; if (d.type === 'progress') stages.push(d.stage); if (d.type === 'error' || d.type === 'complete') { clearTimeout(timeout); worker.terminate(); resolve(d.type === 'error' ? { error: d.message, stages } : { info: d.info, byteLength: d.glb.byteLength, magic: [...new Uint8Array(d.glb).slice(0,4)], stages }); } };
        const buffer = new Uint8Array(input.bytes).buffer; worker.postMessage({ buffer, filename: input.filename, unit: 'mm' }, [buffer]);
      }), { input, workerPath });
      report.push({ filename: input.filename, ...result }); console.log(input.filename, result);
    }
    await mkdir('artifacts/verification', { recursive: true }); await writeFile('artifacts/verification/conversion-results.json', JSON.stringify(report, null, 2));
    if (report[0].error || report[1].error || !report[2].error) throw new Error('Conversion expectations failed.');
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exit(1); });