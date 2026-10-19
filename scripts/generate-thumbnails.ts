import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { samples } from '../src/lib/catalog';
async function main() {
  const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await mkdir('public/images', { recursive: true });
    // Render the real browser scene, not a stock image or an imagined product.
    for (const sample of samples) {
      await page.goto(`http://localhost:5175/render/${sample.id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('canvas', { timeout: 60000 });
      await page.waitForTimeout(1600);
      const url = await page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => canvas.toDataURL('image/png'));
      await writeFile(`public/images/${sample.id}.png`, Buffer.from(url.split(',')[1], 'base64'));
      console.log('Rendered', sample.id);
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exit(1); });