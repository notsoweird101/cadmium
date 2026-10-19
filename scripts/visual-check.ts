import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
async function main() {
  const browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await mkdir('artifacts/verification', { recursive: true });
  const base = process.env.VERIFY_URL ?? 'http://localhost:5176';
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.hero-loading', { state: 'hidden', timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'artifacts/verification/landing-desktop.png' });
  await page.goto(`${base}/explore`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.model-card'); await page.waitForTimeout(1500);
  await page.screenshot({ path: 'artifacts/verification/explore-desktop.png', fullPage: true });
  await page.goto(`${base}/model/planetary-gearbox`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.part-row', { timeout: 60000 }); await page.waitForTimeout(1500);
  await page.screenshot({ path: 'artifacts/verification/viewer-desktop.png' });
  await page.getByRole('slider', { name: 'Exploded view', exact: true }).fill('60'); await page.waitForTimeout(1000);
  await page.screenshot({ path: 'artifacts/verification/exploded-desktop.png' });
  await writeFile('artifacts/verification/browser-errors.json', JSON.stringify(errors, null, 2));
  console.log('Errors:', errors);
  await browser.close();
}
main().catch(error => { console.error(error); process.exit(1); });
