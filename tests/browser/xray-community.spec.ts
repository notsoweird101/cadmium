import {test,expect} from '@playwright/test';

test('X-ray overrides every component and restores the original render mode',async({page})=>{
  await page.goto('/model/planetary-gearbox');await expect(page.locator('.part-row')).toHaveCount(10);
  const canvas=page.locator('.viewer-canvas-wrap canvas').first();
  await page.waitForTimeout(1600);
  await page.getByRole('tab',{name:'appearance',exact:true}).click();
  async function materials(){return canvas.evaluate(element=>{const el=element as unknown as Record<string,any>;let fiber=el[Object.keys(el).find(k=>k.startsWith('__reactFiber'))!];while(fiber){for(const current of [fiber,fiber.alternate]){let h=current?.memoizedState;while(h){const s=h.memoizedState?.current;if(s?.scene?.isScene){const results:any[]=[];s.scene.traverse((o:any)=>{if(o.name.startsWith('cadmium-part:'))results.push({visible:o.visible,type:o.material.type,opacity:o.material.opacity,depthWrite:o.material.depthWrite,depthTest:o.material.depthTest,transparent:o.material.transparent,side:o.material.side,hasMap:Boolean(o.material.map)});});return results;}h=h.next;}}fiber=fiber.return;}throw Error('Scene state missing');});}
  await page.getByRole('combobox',{name:'Render mode'}).selectOption('xray');await page.waitForTimeout(400);
  const xray=await materials();expect(xray).toHaveLength(10);for(const m of xray){expect(m.type).toBe('MeshBasicMaterial');expect(m.opacity).toBeLessThan(.2);expect(m.transparent).toBe(true);expect(m.depthWrite).toBe(false);expect(m.depthTest).toBe(false);expect(m.side).toBe(2);expect(m.hasMap).toBe(false);}
  await page.getByRole('button',{name:'brass material'}).click();await page.getByRole('button',{name:'Explode assembly',exact:true}).click();await page.waitForTimeout(500);for(const m of await materials())expect(m.type).toBe('MeshBasicMaterial');
  await page.getByRole('tab',{name:'inspect',exact:true}).click();await page.getByRole('switch',{name:'Enable section plane'}).click();await page.waitForTimeout(400);for(const m of await materials())expect(m.type).toBe('MeshBasicMaterial');
  await page.screenshot({path:'artifacts/verification/features/xray-all-parts.png'});
  await page.getByRole('tab',{name:'appearance',exact:true}).click();await page.getByRole('combobox',{name:'Render mode'}).selectOption('realistic');await page.waitForTimeout(500);for(const m of await materials()){expect(m.type).toBe('MeshStandardMaterial');expect(m.opacity).toBe(1);expect(m.depthWrite).toBe(true);}
});
test('People and profile settings are navigable and fit mobile',async({page})=>{
  await page.setViewportSize({width:390,height:844});await page.goto('/people');await expect(page.getByRole('heading',{name:'Find your people.'})).toBeVisible();await page.getByRole('searchbox').fill('unlikely_name_123');await page.waitForTimeout(600);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.goto('/settings');await expect(page.getByRole('link',{name:'Sign in to edit your profile'})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
