import { test, expect } from '@playwright/test';
import { PNG } from 'pngjs';

function orangeFraction(bytes: Buffer) {
  const image = PNG.sync.read(bytes);
  let orange = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    const [r, g, b, a] = image.data.subarray(i, i + 4);
    if (a > 200 && r > 160 && g > 65 && g < 195 && b < 150 && r > g * 1.22 && g > b * 1.12) orange++;
  }
  return orange / (image.width * image.height);
}

// Exercise the real postprocessing path even on CI's SwiftShader renderer. Only
// the renderer-name feature detection is overridden, never stencil/WebGL calls.
for (const pipeline of ['direct', 'postprocessed'] as const) {
  test(`inspection chapter has bounded orange cut faces, not a sheet (${pipeline})`, async ({ page }) => {
    test.setTimeout(120000);
    if (pipeline === 'postprocessed') await page.addInitScript(() => {
      for (const prototype of [WebGLRenderingContext.prototype, WebGL2RenderingContext.prototype]) {
        const original = prototype.getParameter;
        prototype.getParameter = function (parameter: number) {
          return parameter === 0x9246 ? 'Regression test GPU (postprocessing enabled)' : original.call(this, parameter);
        };
      }
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto('/');
    await expect(page.locator('.hero-loading')).toHaveCount(0, { timeout: 45000 });
    for (const progress of [.51, .55, .60, .55]) {
      await page.evaluate(p => window.scrollTo(0, p * (document.documentElement.scrollHeight - innerHeight)), progress);
      await page.waitForTimeout(1400);
      const bytes = await page.locator('.story-canvas canvas').screenshot();
      // The old render target lacked stencil and painted ~half the viewport.
      expect(orangeFraction(bytes)).toBeLessThan(.09);
      if (progress === .55) await page.screenshot({ path: `artifacts/verification/scroll-fix/inspection-${pipeline}.png` });
    }
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(1600);
    expect(await page.evaluate(() => scrollY / (document.documentElement.scrollHeight - innerHeight))).toBeGreaterThan(.95);
    expect(errors).toEqual([]);
  });
}

test('hover, wheel zoom, drag and sectioning do not inflate component silhouettes', async ({ page }) => {
  test.setTimeout(120000);
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto('/model/planetary-gearbox');
  await expect(page.locator('.part-row')).toHaveCount(10);
  const canvas = page.locator('.viewer-canvas-wrap canvas').first();
  // Allow the entrance scale/camera to settle even on a loaded software GPU;
  // compare hover alone, not hover plus the remaining entrance animation.
  await page.waitForTimeout(3500);
  await page.mouse.move(5, 5);
  const before = PNG.sync.read(await canvas.screenshot());
  // Hover the rear housing in the tree: stable camera, strongest old shell bug.
  await page.locator('.part-row').nth(5).hover();
  await page.waitForTimeout(500);
  const afterBytes = await canvas.screenshot();
  const after = PNG.sync.read(afterBytes);
  let changed = 0, strongChanges = 0;
  for (let i = 0; i < before.data.length; i += 4) {
    const delta = Math.max(...[0, 1, 2].map(c => Math.abs(before.data[i + c] - after.data[i + c])));
    if (delta > 8) changed++;
    if (delta > 55) strongChanges++;
  }
  // Surface tint may change shaded pixels slightly, never engulf the viewport.
  expect(strongChanges / (before.width * before.height)).toBeLessThan(.015);
  expect(changed / (before.width * before.height)).toBeLessThan(.20);
  const box = await canvas.boundingBox(); if (!box) throw new Error('Canvas missing');
  await page.mouse.move(box.x + box.width * .55, box.y + box.height * .48);
  await page.mouse.wheel(0, -250);
  await page.waitForTimeout(800);
  expect(orangeFraction(await canvas.screenshot())).toBeLessThan(.08);
  await page.mouse.down(); await page.mouse.move(box.x + box.width * .66, box.y + box.height * .56, { steps: 12 }); await page.mouse.up();
  await page.waitForTimeout(500);
  await expect(page.locator('.selection-card')).toHaveCount(0);
  expect(orangeFraction(await canvas.screenshot())).toBeLessThan(.08);
  await page.screenshot({ path: 'artifacts/verification/scroll-fix/viewer-navigation.png' });
  await page.getByRole('button', { name: 'Reset view', exact: true }).click();
  await page.getByRole('switch', { name: 'Enable section plane' }).click();
  await page.waitForTimeout(2500); // Let demand rendering settle before mutating the plane.
  for (const axis of ['X', 'Y', 'Z']) {
    await page.locator('.axis-buttons').getByRole('button', { name: axis, exact: true }).click();
    await page.getByRole('slider', { name: 'Section plane position' }).fill('50');
    await page.waitForTimeout(600);
    // Inspect the actual renderer through React's Canvas ref (test-only, no
    // production debug globals). A stale cap could pass a simple orange-area cap.
    const normals = await canvas.evaluate(element => {
      const node = element as unknown as Record<string, any>;
      let fiber = node[Object.keys(node).find(k => k.startsWith('__reactFiber'))!];
      while (fiber) {
        let hook = fiber.memoizedState;
        while (hook) {
          const state = hook.memoizedState?.current;
          if (state?.scene?.isScene) {
            const normals: number[][] = [];
            state.scene.traverse((object: any) => {
              if (!object.visible) return;
              if (object.name.startsWith('section-cap:')) normals.push(object.position.clone().set(0, 0, 1).applyQuaternion(object.quaternion).toArray());
              if (object.material?.stencilWrite && object.material.colorWrite === false) {
                for (const plane of object.material.clippingPlanes ?? []) normals.push(plane.normal.toArray());
              }
            });
            return normals;
          }
          hook = hook.next;
        }
        fiber = fiber.return;
      }
      throw new Error('Canvas renderer state unavailable');
    });
    expect(normals.length).toBeGreaterThan(0);
    for (const normal of normals) normal.forEach((component, index) => expect(component).toBeCloseTo(index === ['X','Y','Z'].indexOf(axis) ? -1 : 0, 5));
    // Wider inspection panels narrow the canvas; a valid Z cross-section now
    // occupies ~16%. Still reject a sheet, alongside exact cap/mask normals.
    expect(orangeFraction(await canvas.screenshot())).toBeLessThan(.22);
    await page.screenshot({ path: `artifacts/verification/scroll-fix/viewer-section-${axis}.png` });
  }
  await page.getByRole('button', { name: 'Reset view', exact: true }).click();
  await page.locator('.part-select').nth(1).click();
  await expect(page.locator('.selection-card')).toBeVisible();
  await page.getByRole('button', { name: 'Isolate', exact: true }).click();
  await expect(page.locator('.hidden-part')).toHaveCount(9);
  await page.getByRole('button', { name: 'Show all parts' }).click();
  await expect(page.locator('.hidden-part')).toHaveCount(0);
  expect(errors).toEqual([]);
});
