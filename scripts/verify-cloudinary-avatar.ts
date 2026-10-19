import {createClient} from '@supabase/supabase-js';
import {chromium,expect} from '@playwright/test';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
const base=process.env.TEST_BASE_URL||'http://127.0.0.1:5193';
const admin=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,{auth:{persistSession:false}});
let uid='',publicId='',browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;const checks:string[]=[];
const check=(ok:unknown,text:string)=>{if(!ok)throw Error(text);checks.push(text);console.log('PASS '+text);};
async function main(){
 const available=await(await fetch(base+'/api/profile/avatar')).json();check(available.available===true,'Real Cloudinary configuration is available');
 const email=`cadmium-photo-${randomUUID()}@cadmium.invalid`,password=randomBytes(24).toString('hex');
 const a=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{username:'Cloudinary Test Maker'}});if(!a.data.user)throw Error('Create test account failed');uid=a.data.user.id;
 browser=await chromium.launch({headless:true,args:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});const page=await browser.newPage();page.setDefaultTimeout(30000);await page.goto(base+'/sign-in?next=/settings');await page.getByLabel('Email address').fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await page.getByRole('button',{name:'Sign in',exact:true}).click();await expect(page).toHaveURL(/\/settings/);
 const upload=page.waitForResponse(r=>r.url().endsWith('/api/profile/avatar')&&r.request().method()==='POST');await page.getByLabel('Upload profile picture',{exact:true}).setInputFiles('public/images/planetary-gearbox.png');const response=await upload;check(response.ok(),'Profile photo uploaded through signed server Cloudinary flow');const data=await response.json();check(data.avatar_url?.startsWith('https://res.cloudinary.com/'),'Verified Cloudinary URL returned');
 await expect(page.locator('.account-trigger img')).toHaveAttribute('src',data.avatar_url);await expect.poll(()=>page.locator('.account-trigger img').evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth===256)).toBe(true);check(true,'Real 256px image renders in top navigation');
 const profile=await admin.from('profiles').select('avatar_url,avatar_public_id').eq('id',uid).single();publicId=profile.data?.avatar_public_id;check(profile.data?.avatar_url===data.avatar_url&&publicId?.startsWith(`cadmium/avatars/${uid}/`),'Avatar belongs to authenticated owner and is persisted');
 await page.goto(base+'/explore');await expect(page.locator('.account-trigger img')).toHaveAttribute('src',data.avatar_url);check(true,'Photo persists across page navigation');
 await page.goto(base+'/settings');const second=page.waitForResponse(r=>r.url().endsWith('/api/profile/avatar')&&r.request().method()==='POST');await page.getByLabel('Upload profile picture',{exact:true}).setInputFiles('public/images/ball-bearing.png');const secondResponse=await second;check(secondResponse.ok(),'Profile photo replacement succeeds');const replaced=await secondResponse.json();check(!replaced.cleanupPending&&replaced.avatar_url!==data.avatar_url,'Old photo cleanup succeeded and new URL avoids stale cache');
 publicId=(await admin.from('profiles').select('avatar_public_id').eq('id',uid).single()).data?.avatar_public_id;
 await page.screenshot({path:'artifacts/verification/account-media/cloudinary-photo.png'});
}
(async()=>{await mkdir('artifacts/verification/account-media',{recursive:true});let passed=false;try{await main();passed=true;}catch(e){console.error('Cloudinary verification: '+(e as Error).message);}finally{await browser?.close();if(uid){publicId=(await admin.from('profiles').select('avatar_public_id').eq('id',uid).single()).data?.avatar_public_id||publicId;}
 if(publicId){const cloud=process.env.CLOUDINARY_CLOUD_NAME!,key=process.env.CLOUDINARY_API_KEY!,secret=process.env.CLOUDINARY_API_SECRET!,params={invalidate:'true',public_id:publicId,timestamp:String(Math.floor(Date.now()/1000))};const signature=createHash('sha1').update(Object.entries(params).map(([k,v])=>`${k}=${v}`).join('&')+secret).digest('hex');const r=await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/destroy`,{method:'POST',body:new URLSearchParams({...params,signature,api_key:key})});if(!r.ok)passed=false;}
 if(uid)await admin.auth.admin.deleteUser(uid);await writeFile('artifacts/verification/account-media/cloudinary-live.json',JSON.stringify({at:new Date().toISOString(),base,passed,checks,cleanup:'temporary photo and account removed'},null,2));console.log(JSON.stringify({passed,checks:checks.length}));if(!passed)process.exitCode=1;}})();
