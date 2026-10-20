import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {featuredFixture} from './featured-fixture';

test('F3D is retired and model animation records a real video at adjustable speed',async({page})=>{
 await page.goto('/upload');await expect(page.getByLabel('Choose model files')).not.toHaveAttribute('accept',/f3d/i);await expect(page.locator('.format-badges')).not.toContainText('F3D');
 const gone=await page.request.post('/api/conversions/f3d',{data:{action:'reserve'}});expect(gone.status()).toBe(410);
 await page.goto('/model/planetary-gearbox');await expect(page.locator('.part-row')).toHaveCount(10);await page.waitForTimeout(1000);
 await page.getByRole('tab',{name:'motion',exact:true}).click();
 await page.getByRole('slider',{name:'Animation speed'}).fill('2');await expect(page.locator('output')).toHaveText('2.00×');
 await page.getByRole('button',{name:'Record animation',exact:true}).click();await expect(page.getByRole('button',{name:'Stop recording',exact:true})).toBeVisible();await page.waitForTimeout(2600);
 await page.getByRole('button',{name:'Stop recording',exact:true}).click();const link=page.getByRole('link',{name:/Download recording/});await expect(link).toBeVisible();
 const download=page.waitForEvent('download');await link.click();const result=await download;expect(result.suggestedFilename()).toMatch(/animation\.(webm|mp4)$/);const bytes=await readFile((await result.path())!);expect(bytes.length).toBeGreaterThan(2000);if(result.suggestedFilename().endsWith('webm'))expect([...bytes.subarray(0,4)]).toEqual([26,69,223,163]);
 const video=await link.evaluate(async a=>{const element=document.createElement('video');element.muted=true;element.src=(a as HTMLAnchorElement).href;return new Promise<{width:number;height:number}>((resolve,reject)=>{element.onloadeddata=()=>resolve({width:element.videoWidth,height:element.videoHeight});element.onerror=()=>reject(Error('Recording decode failed'));});});expect(video.width).toBeGreaterThan(100);expect(video.height).toBeGreaterThan(100);
 await page.getByRole('tab',{name:'appearance',exact:true}).click();await page.getByRole('combobox',{name:'Render mode'}).selectOption('xray');await page.waitForTimeout(500);await page.screenshot({path:'artifacts/verification/account-media/xray.png'});
});

test('wireless assembly stays visible below Motion with all original components represented',async({page})=>{
 await featuredFixture(page);
 test.setTimeout(120000);await page.setViewportSize({width:1280,height:800});const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('/');await expect(page.locator('.hero-loading')).toHaveCount(0,{timeout:45000});
 for(const progress of [.77,.83,.91,.98]){
  await page.evaluate(p=>scrollTo(0,p*(document.documentElement.scrollHeight-innerHeight)),progress);await page.waitForTimeout(progress===.77?5000:1800);
  const state=await page.locator('.story-canvas canvas').evaluate(el=>{const node=el as unknown as Record<string,any>;let f=node[Object.keys(node).find(k=>k.startsWith('__reactFiber'))!];while(f){for(const current of [f,f.alternate]){let h=current?.memoizedState;while(h){const state=h.memoizedState?.current;if(state?.scene?.isScene){const object=state.scene.getObjectByName('wireless-finale');if(!object)return null;return{parts:object.userData.sourceParts,visible:object.parent.visible,drawMeshes:object.children.length,spread:Math.max(...object.children.map((c:any)=>c.position.z))-Math.min(...object.children.map((c:any)=>c.position.z))};}h=h.next;}}f=f.return;}return null;});
  expect(state).not.toBeNull();expect(state!.parts).toBe(755);expect(state!.visible).toBe(true);expect(state!.drawMeshes).toBeLessThan(100);if(progress>.9)expect(state!.spread).toBeGreaterThan(30);
  await page.screenshot({path:`artifacts/verification/account-media/finale-${progress}.png`});
 }
 expect(errors).toEqual([]);
});
