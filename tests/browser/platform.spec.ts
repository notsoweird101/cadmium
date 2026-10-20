import { test, expect } from '@playwright/test';
test('landing story, menu, keyboard dismissal and CTA', async ({ page }) => {
  await page.goto('/'); await expect(page.getByRole('heading', { name: 'Engineering, unfolded.' })).toBeVisible();
  await page.getByRole('button', { name: 'Open menu' }).click(); await expect(page.getByRole('dialog', { name: 'Site menu' })).toBeVisible();
  await page.keyboard.press('Escape'); await expect(page.getByRole('dialog', { name: 'Site menu' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Explore the models' }).click(); await expect(page).toHaveURL(/explore/);
});
test('catalog searches, filters, resets and links to models', async ({ page }) => {
  // Public community uploads can grow; assert the six fixed originals without
  // deleting/stubbing the user's real catalog or assuming it remains empty.
  const originals = page.locator('.model-card').filter({ hasText: 'CADmium originals' });
  await page.goto('/explore'); await expect(originals).toHaveCount(6);
  await page.getByRole('textbox', { name: 'Search models' }).fill('bearing'); await expect(originals).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search models' }).fill('nothing matches'); await expect(page.getByText('No parts in this drawer.')).toBeVisible();
  await page.getByRole('button', { name: 'Reset filters' }).click(); await expect(originals).toHaveCount(6);
  await page.getByRole('button', { name: 'Assemblies', exact: true }).click(); await expect(originals).toHaveCount(2);
});
test('viewer loads, selects, isolates, explodes, sections, renders, downloads', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('/model/planetary-gearbox'); await expect(page.locator('.part-row')).toHaveCount(10);
  await page.locator('.part-select').nth(1).click(); await expect(page.locator('.selection-card')).toBeVisible();
  await page.getByRole('button', { name: 'Isolate', exact: true }).click(); await expect(page.locator('.hidden-part')).toHaveCount(9);
  await page.getByRole('button', { name: 'Show all parts' }).click(); await expect(page.locator('.hidden-part')).toHaveCount(0);
  await page.getByRole('slider', { name: 'Exploded view', exact: true }).fill('65'); await expect(page.getByText('65%', { exact: true })).toBeVisible();
  await page.getByRole('tab',{name:'appearance',exact:true}).click();
  await page.getByRole('combobox', { name: 'Render mode' }).selectOption('xray'); await expect(page.getByRole('combobox', { name: 'Render mode' })).toHaveValue('xray');
  await page.getByRole('combobox', { name: 'Render mode' }).selectOption('realistic');
  await page.getByRole('button', { name: 'brass material' }).click(); await expect(page.getByRole('button', { name: 'brass material' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('tab',{name:'inspect',exact:true}).click();
  await page.getByRole('button', { name: 'Reset view', exact: true }).click();
  await page.getByRole('switch', { name: 'Enable section plane' }).click(); await expect(page.getByRole('switch', { name: 'Enable section plane' })).toBeChecked();
  await page.getByRole('slider', { name: 'Section plane position' }).fill('45');
  await page.screenshot({ path: 'artifacts/verification/section-desktop.png' });
  await page.getByRole('button', { name: 'Reset view', exact: true }).click();
  await page.getByRole('button', { name: 'front', exact: true }).click(); await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'Measure distance', exact: true }).click(); await expect(page.getByText('Pick the first point on the model')).toBeVisible();
  const bounds = await page.locator('.viewer-canvas-wrap canvas').boundingBox();
  if (!bounds) throw new Error('Viewer canvas is missing');
  await page.mouse.click(bounds.x + bounds.width * .38, bounds.y + bounds.height * .50);
  await page.mouse.click(bounds.x + bounds.width * .62, bounds.y + bounds.height * .50);
  await expect(page.locator('.measurement-label')).toContainText('mm');
  await page.getByRole('button', { name: 'Close measurement' }).click();
  await page.getByRole('button', { name: 'Play animation', exact: true }).click(); await expect(page.getByRole('button', { name: 'Pause animation', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Pause animation', exact: true }).click();
  const downloadPromise = page.waitForEvent('download'); await page.getByRole('button', { name: 'Screenshot PNG', exact: true }).click(); const download = await downloadPromise; expect(download.suggestedFilename()).toContain('.png');
  await page.getByRole('button', { name: 'Download', exact: true }).click(); const filePromise = page.waitForEvent('download'); await page.getByRole('button', { name: 'Optimized GLB' }).click(); expect((await filePromise).suggestedFilename()).toContain('.glb');
  expect(errors).toEqual([]);
});
test('all sample GLBs load with expected part counts', async ({ page }) => {
  for (const [id, count] of [['spur-gear-pair',4],['ball-bearing',12],['bevel-gear-set',4],['worm-drive',4],['gear-pump',8]] as const) {
    await page.goto(`/model/${id}`); await expect(page.locator('.part-row')).toHaveCount(count);
  }
});
test('guest save, upload, and workspace enforce sign-in', async ({ page }) => {
  await page.goto('/model/ball-bearing'); await expect(page.locator('.part-row')).toHaveCount(12); await page.getByRole('button', { name: 'Save', exact: true }).click(); await expect(page).toHaveURL(/sign-in/);
  await page.goto('/upload'); await page.getByRole('button', { name: 'Choose a file' }).click(); await expect(page).toHaveURL(/sign-in/);
  await page.goto('/dashboard'); await expect(page.getByRole('link', { name: 'Open your workspace' })).toBeVisible();
});
test('auth reports its real connection state, never a fake login', async ({ page }) => {
  await page.goto('/sign-in');
  const unconfigured = await page.locator('.service-notice').count() > 0;
  await page.getByLabel('Email address').fill(`cadmium-negative-${Date.now()}@example.com`); await page.getByLabel('Password', { exact: true }).fill('not-a-real-account-password'); await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('.form-error')).toContainText(unconfigured ? 'not connected' : 'Invalid login credentials');
});
test('mobile landing and platform have no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/', '/explore', '/model/planetary-gearbox', '/upload', '/sign-in']) {
    await page.goto(path); if (path === '/') await page.waitForSelector('.hero-loading', { state: 'hidden', timeout: 60000 }); else if (path.startsWith('/model/')) await expect(page.locator('.part-row')).toHaveCount(10); else await page.waitForTimeout(1000);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `artifacts/verification/mobile-${path === '/' ? 'landing' : path.split('/')[1]}.png` });
  }
});
test('theme preference persists and reduced-motion story is usable', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); await page.goto('/explore');
  await page.getByRole('button', { name: 'Toggle color theme' }).click(); await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.goto('/'); await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark'); await expect(page.getByRole('link', { name: 'Explore the models' })).toBeVisible();
});