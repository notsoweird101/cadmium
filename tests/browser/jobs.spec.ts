import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { jobsFixture, jobId, modelId, versionId } from './jobs-fixture';
const step = { name: 'bracket.step', mimeType: 'application/octet-stream', buffer: Buffer.from('ISO-10303-21;\nHEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;') };

test('confirmed stages, retries and model completion never pretend to be percent progress', async ({ page }, info) => {
  const state = await jobsFixture(page); await page.goto(`/jobs/${jobId}`);
  await expect(page.locator('.job-stage')).toHaveText('queued');
  state.job.status = 'running'; state.job.stage = 'converting'; state.job.attempts = 1;
  await page.getByRole('button', { name: 'Refresh jobs' }).click(); await expect(page.locator('.job-stage')).toHaveText('converting');
  await expect(page.locator('.job-card')).not.toContainText('%');
  await page.screenshot({ path: join(tmpdir(), `cadmium-${info.project.name}-progress.png`), fullPage: true });
  state.job.status = 'retrying'; state.job.attempts = 2;
  await page.getByRole('button', { name: 'Refresh jobs' }).click(); await expect(page.locator('.job-stage')).toHaveText('retrying');
  await expect(page.locator('.job-card')).toContainText('Attempt 2 of 3');
  state.job.status = 'succeeded';
  await page.getByRole('button', { name: 'Refresh jobs' }).click(); await expect(page.locator('.job-stage')).toHaveText('ready');
  await expect(page.getByRole('link', { name: 'Open model' })).toHaveAttribute('href', `/model/${modelId}`);
  expect(state.downloadReads).toBe(0); expect(state.errors).toEqual([]); expect(state.external).toEqual([]);
});
test('cancellation is a confirmed server state, not an attempt reset', async ({ page }) => {
  const state = await jobsFixture(page); state.job.status = 'running'; state.job.stage = 'validating'; state.job.attempts = 1;
  await page.goto(`/jobs/${jobId}`); await page.getByRole('button', { name: 'Cancel job' }).click();
  await expect(page.locator('.job-stage')).toHaveText('cancelled'); await expect(page.getByRole('button', { name: 'Cancel job' })).toHaveCount(0);
  await expect(page.locator('.job-card')).toContainText('Attempt 1 of 3'); expect(state.submissions).toHaveLength(0); expect(state.errors).toEqual([]);
});
test('ready downloads require explicit clicks and revoked or expired links do not loop', async ({ page }) => {
  const state = await jobsFixture(page); state.job.kind = 'download'; state.job.status = 'succeeded'; state.downloadStatus = 403;
  await page.goto(`/jobs/${jobId}`); const get = page.getByRole('button', { name: 'Get download' }); await expect(get).toBeVisible();
  expect(state.downloadReads).toBe(0); await expect(page.locator('.job-card')).toContainText('Nothing has been saved');
  await get.click(); await expect(page.locator('.job-card').getByRole('alert')).toContainText('no longer have access'); expect(state.downloadReads).toBe(1);
  state.downloadStatus = 410; await get.click(); await expect(page.locator('.job-card').getByRole('alert')).toContainText('expired'); expect(state.downloadReads).toBe(2);
  state.downloadStatus = 200; const download = page.waitForEvent('download'); await get.click(); expect((await download).suggestedFilename()).toBe('fixture-originals.zip');
  await expect(page.locator('a[href*="__fixture_download"]')).toHaveCount(0); expect(state.downloadReads).toBe(3); expect(state.errors).toEqual([]);
});
test('inbox, keyboard navigation and the mobile account menu coexist without overflow', async ({ page }, info) => {
  const state = await jobsFixture(page); state.job.status = 'succeeded'; await page.goto('/jobs');
  await expect(page.getByRole('link', { name: 'Jobs and notifications, 1 unread', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Account: Fixture maker' }).click(); await expect(page.getByRole('menu', { name: 'Account menu' })).toBeVisible();
  await page.keyboard.press('Escape'); await expect(page.getByRole('button', { name: 'Account: Fixture maker' })).toBeFocused();
  await page.getByRole('button', { name: /Mark notification as read/ }).click(); await expect(page.locator('.notification-inbox')).toContainText('0 unread');
  await expect(page.locator('.jobs-badge')).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth); expect(overflow).toBe(false);
  await page.screenshot({ path: join(tmpdir(), `cadmium-${info.project.name}-inbox.png`), fullPage: true });
  await page.getByRole('button', { name: 'Toggle color theme' }).click(); await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByRole('link', { name: 'Upload a model', exact: true })).toHaveCSS('background-color', 'rgb(248, 248, 241)');
  await page.screenshot({ path: join(tmpdir(), `cadmium-${info.project.name}-inbox-light.png`), fullPage: true });
  await page.getByRole('link', { name: 'Your model is ready to view.' }).focus(); await page.keyboard.press('Enter'); await expect(page).toHaveURL(`/jobs/${jobId}`);
  expect(state.errors).toEqual([]);
});
test('original-only multi-file reservations preserve placements and retry the identical job body', async ({ page }, info) => {
  const state = await jobsFixture(page); state.dropSubmissions = 1; await page.goto(`/upload?revisionOf=${modelId}`);
  await expect(page.getByRole('button', { name: 'Account: Fixture maker' })).toBeVisible();
  await page.getByLabel('Choose model files').setInputFiles([step, { ...step, name: 'shaft.STP' }]);
  await expect(page.getByRole('heading', { name: 'Process STEP files in the background.' })).toBeVisible();
  await page.locator('.assembly-file').first().locator('summary').click(); await page.getByLabel('translation X for bracket.step').fill('12.5');
  await page.getByLabel('rotation Z for bracket.step').fill('90');
  await page.locator('.background-upload').getByLabel('Model title').fill('Fixture revision');
  await page.getByLabel('Revision name').fill('Server revision'); await page.getByLabel('What changed?').fill('Placements retained.');
  await expect(page.getByLabel('Who can see it?')).toBeDisabled();
  await page.screenshot({ path: join(tmpdir(), `cadmium-${info.project.name}-upload.png`), fullPage: true });
  await page.getByRole('button', { name: 'Upload originals & start job' }).click(); await expect(page).toHaveURL(`/jobs/${jobId}`);
  expect(state.reservations).toHaveLength(1); const reserve = state.reservations[0];
  expect(reserve).toMatchObject({ action: 'reserve', processing: 'server', revisionOf: modelId, revisionLabel: 'Server revision', revisionNotes: 'Placements retained.' });
  expect(reserve.files).toEqual([{ name: step.name, size: step.buffer.length, unit: 'mm', translation: [12.5, 0, 0], rotation: [0, 0, 90] }, { name: 'shaft.STP', size: step.buffer.length, unit: 'mm', translation: [0, 0, 0], rotation: [0, 0, 0] }]);
  expect(state.submissions).toHaveLength(2); expect(state.submissions[0]).toEqual(state.submissions[1]);
  expect(Object.keys(state.submissions[0]).sort()).toEqual(['details', 'kind', 'requestKey', 'reservationId']);
  expect(state.tus.filter(request => request.method === 'POST')).toHaveLength(2);
  for (const request of state.tus) { expect(request.headers['x-signature']).toMatch(/^signed-source-/); expect(request.headers.authorization).toBeUndefined(); }
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(/signed-source|fixture-\d|resumable/);
  expect(state.errors).toEqual([]); expect(state.external).toEqual([]);
});
test('a cancelled TUS transfer resumes the same reservation in-tab with six-MiB chunks', async ({ page }) => {
  const state = await jobsFixture(page); state.failPatch = true; await page.goto('/upload');
  await expect(page.getByRole('button', { name: 'Account: Fixture maker' })).toBeVisible();
  const buffer = Buffer.alloc(6 * 1024 * 1024 + 4096, 32); step.buffer.copy(buffer);
  await page.getByLabel('Choose model files').setInputFiles({ ...step, buffer });
  await page.getByRole('button', { name: 'Upload originals & start job' }).click();
  await expect.poll(() => state.tus.some(request => request.method === 'PATCH')).toBe(true);
  await page.getByRole('button', { name: 'Cancel transfer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Resume transfer in this tab' })).toBeEnabled(); expect(state.submissions).toHaveLength(0);
  await expect(page.getByLabel('Original file transfer')).toHaveAttribute('max', String(buffer.length));
  state.failPatch = false; await page.getByRole('button', { name: 'Resume transfer in this tab' }).click(); await expect(page).toHaveURL(`/jobs/${jobId}`);
  expect(state.reservations).toHaveLength(1); expect(state.tus.filter(request => request.method === 'POST')).toHaveLength(1);
  expect(state.tus.some(request => request.method === 'HEAD')).toBe(true);
  expect(Math.max(...state.tus.map(request => request.bytes))).toBeLessThanOrEqual(6 * 1024 * 1024);
  expect(state.errors).toEqual([]);
});
for (const format of ['glb', 'original'] as const) test(`signed-in ${format} downloads queue the displayed immutable version`, async ({ page }) => {
  const state = await jobsFixture(page); await page.goto(`/model/${modelId}`);
  await expect(page.locator('.part-row')).toHaveCount(10); await page.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Download options' })).toContainText('No automatic download');
  await page.getByRole('button', { name: format === 'glb' ? 'Optimized GLB' : 'Original (STEP)', exact: true }).click(); await expect(page).toHaveURL(`/jobs/${jobId}`);
  expect(state.submissions).toHaveLength(1); expect(state.submissions[0]).toMatchObject({ kind: 'download', modelId, versionId, format }); expect(state.downloadReads).toBe(0); expect(state.errors).toEqual([]);
});
for (const signedIn of [false, true]) test(`${signedIn ? 'signed-in' : 'guest'} local samples keep direct downloads`, async ({ page }) => {
  const state = await jobsFixture(page, signedIn); await page.goto('/model/planetary-gearbox'); await expect(page.locator('.part-row')).toHaveCount(10);
  await page.getByRole('button', { name: 'Download', exact: true }).click(); const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Optimized GLB', exact: true }).click(); expect((await download).suggestedFilename()).toMatch(/\.glb$/);
  expect(state.submissions).toHaveLength(0); expect(state.errors).toEqual([]);
});
test('guest remote models still use the existing direct authorized download', async ({ page }) => {
  const state = await jobsFixture(page, false); await page.goto(`/model/${modelId}`); await expect(page.locator('.part-row')).toHaveCount(10);
  await page.getByRole('button', { name: 'Download', exact: true }).click(); const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Original (STEP)', exact: true }).click(); await download; expect(state.submissions).toHaveLength(0);
});
test('unsupported formats retain actual local conversion when jobs are enabled', async ({ page }) => {
  const state = await jobsFixture(page); await page.goto('/upload'); await expect(page.getByRole('button', { name: 'Account: Fixture maker' })).toBeVisible();
  const buffer = Buffer.from('solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 10 0 0\nvertex 0 10 0\nendloop\nendfacet\nendsolid triangle');
  await page.getByLabel('Choose model files').setInputFiles({ name: 'triangle.stl', mimeType: 'application/octet-stream', buffer });
  await expect(page.getByText('Background processing supports STEP/STP originals only.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Prepare the model' }).click(); await expect(page.getByRole('button', { name: 'Save your model' })).toBeVisible({ timeout: 60000 });
  expect(state.reservations).toHaveLength(0); expect(state.submissions).toHaveLength(0); expect(state.errors).toEqual([]);
});
for (const status of [200, 503]) test(`disabled or unavailable capabilities (${status}) leave STEP local preparation available`, async ({ page }) => {
  const state = await jobsFixture(page); state.enabled = false; state.capabilityStatus = status;
  await page.goto('/upload'); await expect(page.getByRole('button', { name: 'Account: Fixture maker' })).toBeVisible(); await page.getByLabel('Choose model files').setInputFiles(step);
  await expect(page.getByRole('button', { name: 'Prepare the model' })).toBeVisible(); await expect(page.locator('.background-upload')).toHaveCount(0);
  await expect(page.locator('.service-notice')).toContainText('remain available'); expect(state.errors).toEqual([]);
});
test('polling pauses hidden, retains last state on transient errors, and resumes with backoff', async ({ page }) => {
  const state = await jobsFixture(page); state.job.status = 'running'; state.job.stage = 'converting'; await page.clock.install(); await page.goto(`/jobs/${jobId}`);
  await expect(page.locator('.job-stage')).toHaveText('converting'); const initial = state.jobReads;
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.fastForward(60000); expect(state.jobReads).toBe(initial);
  state.failReads = 1;
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.getByText(/this does not mean the job failed/)).toBeVisible(); await expect(page.locator('.job-stage')).toHaveText('converting');
  const failed = state.jobReads; await page.clock.fastForward(6000); expect(state.jobReads).toBe(failed);
  state.job.status = 'succeeded'; await page.clock.fastForward(6000); await expect(page.locator('.job-stage')).toHaveText('ready');
  const completed = state.jobReads; await page.clock.fastForward(60000); expect(state.jobReads).toBe(completed); expect(state.errors).toEqual([]);
});
test('guest and unknown-job pages do not expose job controls or another account state', async ({ page }) => {
  const state = await jobsFixture(page, false); await page.goto('/jobs'); await expect(page.getByRole('link', { name: /Sign in to see your jobs/ })).toBeVisible(); expect(state.jobReads).toBe(0);
});
test('unknown authenticated job IDs get a uniform unavailable message', async ({ page }) => {
  const state = await jobsFixture(page); await page.goto('/jobs/70000000-0000-4000-8000-000000000007');
  await expect(page.getByText(/This item is unavailable or you no longer have access/)).toBeVisible(); await expect(page.locator('.job-card')).toHaveCount(0); expect(state.errors).toEqual([]);
});
test('jobs disabled keeps signed-in model downloads direct with an explanatory note', async ({ page }) => {
  const state = await jobsFixture(page); state.enabled = false; await page.goto(`/model/${modelId}`); await expect(page.locator('.part-row')).toHaveCount(10);
  await page.getByRole('button', { name: 'Download', exact: true }).click(); await expect(page.getByRole('group', { name: 'Download options' })).toContainText('not enabled');
  const download = page.waitForEvent('download'); await page.getByRole('button', { name: 'Optimized GLB', exact: true }).click(); await download;
  expect(state.submissions).toHaveLength(0); expect(state.errors).toEqual([]);
});
test('repeated polling errors stop after five failures until an explicit refresh', async ({ page }) => {
  const state = await jobsFixture(page); await page.clock.install(); await page.goto(`/jobs/${jobId}`); await expect(page.locator('.job-stage')).toHaveText('queued');
  state.failReads = 99; const initial = state.jobReads;
  for (const [index, delay] of [6000, 12000, 24000, 48000, 60000].entries()) {
    await page.clock.fastForward(delay); await expect.poll(() => state.jobReads).toBe(initial + index + 1);
    await expect(page.getByRole('button', { name: 'Refresh jobs' })).toBeEnabled();
  }
  await page.clock.fastForward(300000); expect(state.jobReads).toBe(initial + 5); await expect(page.locator('.job-stage')).toHaveText('queued');
  state.failReads = 0; state.job.status = 'failed'; state.job.error_code = 'INVALID_STEP';
  await page.getByRole('button', { name: 'Refresh jobs' }).click(); await expect(page.locator('.job-stage')).toHaveText('failed');
  await expect(page.locator('.job-card')).toContainText('INVALID_STEP'); await expect(page.getByRole('button', { name: /Retry job/ })).toHaveCount(0);
});
