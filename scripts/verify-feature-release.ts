import {createClient} from '@supabase/supabase-js';
import {createServerClient} from '@supabase/ssr';
import {chromium,expect} from '@playwright/test';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {unzipSync} from 'fflate';

// Explicit temporary remote writes, scoped cleanup. Never run at app startup.
const base=process.env.TEST_BASE_URL??'http://127.0.0.1:5192',url=process.env.NEXT_PUBLIC_SUPABASE_URL!,key=process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const admin=createClient(url,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false,autoRefreshToken:false}});
const guest=createClient(url,key,{auth:{persistSession:false}});
const users:string[]=[],paths:string[]=[],checks:string[]=[],secretValues:string[]=[process.env.SUPABASE_SERVICE_ROLE_KEY!];
let modelId='',browser:Awaited<ReturnType<typeof chromium.launch>>|undefined,stage='initialization';
const check=(ok:unknown,label:string)=>{stage=label;if(!ok)throw Error(label);checks.push(label);console.log('PASS '+label);};
async function account(label:string){const email=`cadmium-feature-${randomUUID()}@cadmium.invalid`,password=randomBytes(24).toString('hex');secretValues.push(email,password);const r=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{username:label}});if(r.error||!r.data.user)throw Error('Test account creation failed');const id=r.data.user.id;users.push(id);const jar=new Map<string,string>();const client=createServerClient(url,key,{cookies:{getAll:()=>[...jar].map(([name,value])=>({name,value})),setAll:cs=>cs.forEach(({name,value})=>jar.set(name,value))}});const login=await client.auth.signInWithPassword({email,password});if(login.error)throw Error('Test login failed');return{id,email,password,client,cookie:()=>[...jar].map(([k,v])=>`${k}=${v}`).join('; ')};}
async function req(path:string,cookie='',method='GET',body?:object){const r=await fetch(base+path,{method,headers:{Cookie:cookie,Origin:new URL(base).origin,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(60000)});return{r,d:await r.json()};}
async function main(){
  const a=await account('Assembly Maker'),b=await account('Follower Maker'),suffix=randomBytes(4).toString('hex'),ha='maker_'+suffix,hb='follower_'+suffix;
  check((await req('/api/profile','', 'PATCH',{handle:ha,username:'No'})).r.status===401,'Guest cannot change profiles');
  check((await req('/api/profile',a.cookie(),'PATCH',{handle:ha,username:'Assembly Maker',bio:'Feature verification'})).r.ok,'Owner sets a searchable unique username');
  check((await req('/api/profile',b.cookie(),'PATCH',{handle:ha,username:'Duplicate'})).r.status===409,'Duplicate username is rejected');
  check((await req('/api/profile',b.cookie(),'PATCH',{handle:hb,username:'Follower Maker',bio:''})).r.ok,'Second owner creates profile');
  check((await req('/api/people?q='+ha)).d.profiles.some((p:any)=>p.handle===ha),'Public username search returns maker');
  const spoof=await b.client.from('profiles').update({bio:'spoof'}).eq('id',a.id).select('id');check(!spoof.error&&spoof.data.length===0,'RLS prevents editing another profile');
  check((await req('/api/people/'+ha,b.cookie(),'POST')).r.ok,'Follow another user');
  check((await req('/api/people/'+ha,b.cookie(),'POST')).r.ok,'Follow is idempotent');
  const followed=await req('/api/people/'+ha,b.cookie());check(followed.d.followers===1&&followed.d.isFollowing,'Follower count and relationship persist');
  check((await req('/api/people/'+ha,a.cookie(),'POST')).r.status===400,'Self-follow refused');
  check(Boolean((await b.client.from('follows').insert({follower_id:a.id,followed_id:b.id})).error),'RLS prevents spoofing follower identity');
  const f3d=await req('/api/conversions/f3d');check(f3d.d.available===false,'F3D configuration gap is explicit, not a fake converter');
  check((await req('/api/conversions/f3d',a.cookie(),'POST',{action:'reserve',filename:'test.f3d',size:100,consent:true})).r.status===503,'Missing Autodesk credentials fail closed');

  stage='browser multi-file STEP upload';browser=await chromium.launch({headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(30000);const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/sign-in?next=/upload');await page.getByLabel('Email address').fill(a.email);await page.getByLabel('Password',{exact:true}).fill(a.password);await page.getByRole('button',{name:'Sign in',exact:true}).click();await expect(page).toHaveURL(/\/upload/);
  const step=await readFile('../04-camera-fixture/cad/camera-fixture.step');
  await page.getByLabel('Choose model files').setInputFiles([{name:'base.step',mimeType:'application/step',buffer:step},{name:'cover.step',mimeType:'application/step',buffer:step}]);
  await expect(page.locator('.assembly-file')).toHaveCount(2);
  await page.locator('.assembly-file').nth(1).locator('summary').click();
  await page.getByLabel('translation X for cover.step',{exact:true}).fill('300');
  await page.getByRole('button',{name:'Prepare the model',exact:true}).click();
  await expect(page.getByLabel('Model title')).toBeVisible({timeout:180000});
  await expect(page.getByLabel('Combined assembly preview')).toBeVisible();
  await page.getByLabel('Model title').fill('Temporary multi-source STEP assembly');
  await page.screenshot({path:'artifacts/verification/features/multi-file-preview.png'});
  check(true,'Two real STEP files converted with per-source placement and interactive preview');
  await page.getByRole('button',{name:'Save your model',exact:true}).click();
  await expect(page).toHaveURL(/\/model\/[a-f0-9-]{36}$/,{timeout:90000});modelId=page.url().split('/').pop()!;
  const stored=await admin.from('models').select('*').eq('id',modelId).single();if(stored.error)throw Error('Uploaded record missing');
  paths.push(stored.data.glb_path,stored.data.thumbnail_path,...stored.data.source_files.map((s:any)=>s.path));
  check(stored.data.source_files.length===2&&stored.data.source_files[1].translation[0]===300,'Both source files and transforms preserved in database');
  check(Math.abs(Math.max(...stored.data.bbox)-450)<1,'Combined bounds preserve 300 mm source separation (450 mm envelope)');
  await expect(page.locator('.part-row')).toHaveCount(stored.data.part_count,{timeout:30000});
  check(stored.data.part_count>=2,'Combined assembly components remain individually selectable');
  for(const cookie of ['',b.cookie()])check((await req('/api/models/'+modelId,cookie)).r.status===404,'Private assembly unavailable to guest/other user');
  for(const path of stored.data.source_files.map((s:any)=>s.path))check(Boolean((await guest.storage.from('models').createSignedUrl(path,60)).error),'Original assembly source cannot bypass privacy');
  const publicPage=await req('/api/people/'+ha,a.cookie());check(!publicPage.d.models.some((m:any)=>m.id===modelId),'Public profile does not reveal private uploads, even to owner');
  await page.getByRole('button',{name:'Download',exact:true}).click();const downloaded=page.waitForEvent('download');await page.getByRole('button',{name:'Original (ASSEMBLY)',exact:true}).click();const file=await downloaded;const archive=unzipSync(new Uint8Array(await readFile((await file.path())!)));check(Boolean(archive['01-base.step']&&archive['02-cover.step']&&archive['assembly-manifest.json']),'Original ZIP includes every source plus placement manifest');
  check(Buffer.from(archive['01-base.step']).equals(step)&&Buffer.from(archive['02-cover.step']).equals(step),'Original STEP bytes are unchanged');

  stage='profile browser';await page.goto(base+'/settings');await expect(page.getByLabel('Username',{exact:true})).toHaveValue(ha);await page.getByLabel('Display name',{exact:true}).fill('Verified Assembly Maker');await page.getByRole('button',{name:'Save profile',exact:true}).click();await expect(page.getByRole('status')).toContainText('Profile saved');check(true,'Profile settings work in browser');
  const contextB=await browser.newContext({viewport:{width:1200,height:900}}),pb=await contextB.newPage();await pb.goto(base+'/sign-in?next='+encodeURIComponent('/users/'+ha));await pb.getByLabel('Email address').fill(b.email);await pb.getByLabel('Password',{exact:true}).fill(b.password);await pb.getByRole('button',{name:'Sign in',exact:true}).click();await expect(pb.getByRole('button',{name:'Unfollow',exact:true})).toBeVisible();await pb.getByRole('button',{name:'Unfollow',exact:true}).click();await expect(pb.getByRole('button',{name:'Follow',exact:true})).toBeVisible();await pb.getByRole('button',{name:'Follow',exact:true}).click();await expect(pb.getByText('1 followers',{exact:true})).toBeVisible();check(true,'Follow and unfollow work in browser');
  await page.goto(base+'/people');await page.getByRole('searchbox').fill(ha);await expect(page.getByRole('heading',{name:'Verified Assembly Maker',exact:true})).toBeVisible();check(true,'People search shows updated display name');
  await page.screenshot({path:'artifacts/verification/features/people-search.png'});
  const publish=await a.client.from('models').update({visibility:'public'}).eq('id',modelId);check(!publish.error,'Owner can publish assembled model');
  check((await req('/api/people/'+ha)).d.models.some((m:any)=>m.id===modelId),'Public model appears on maker profile');
  const unlisted=await a.client.from('models').update({visibility:'unlisted'}).eq('id',modelId);check(!unlisted.error,'Owner can unlist assembled model');
  check(!(await req('/api/people/'+ha)).d.models.some((m:any)=>m.id===modelId),'Unlisted assembly excluded from public profile');
  const shared=await req('/api/models/'+modelId);check(shared.r.ok&&shared.d.sources.length===2,'Known unlisted link authorizes both originals');
  check((await req('/api/models/'+modelId,b.cookie(),'DELETE')).r.status===404,'Non-owner cannot delete assembly');
  check((await req('/api/models/'+modelId,a.cookie(),'DELETE')).r.ok,'Owner deletes full assembly');
  for(const path of paths)check(Boolean((await admin.storage.from('models').info(path)).error),'Every assembly asset removed');
  check(errors.length===0,'No captured browser page errors');
}
async function run(){await mkdir('artifacts/verification/features',{recursive:true});let passed=false,failure='';try{await main();passed=true;}catch(e){failure=stage+': '+(e as Error).message;for(const s of secretValues)failure=failure.replaceAll(s,'[redacted]');console.error(failure);}finally{await browser?.close();if(paths.length)await admin.storage.from('models').remove(paths);if(modelId)await admin.from('models').delete().eq('id',modelId);for(const id of users){const cleanup=await admin.auth.admin.deleteUser(id);if(cleanup.error){passed=false;failure+=' cleanup failed';}}await writeFile('artifacts/verification/features/live-results.json',JSON.stringify({at:new Date().toISOString(),base,passed,checks,failure},null,2));console.log(JSON.stringify({passed,checks:checks.length,cleanupUsers:users.length}));if(!passed)process.exitCode=1;}}
run();
