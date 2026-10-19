import {afterEach,beforeEach,it,expect,vi} from 'vitest';
vi.mock('server-only',()=>({}));
import {beginF3d,pollF3d,removeF3d} from '../../src/lib/autodesk';
const response=(data:object,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
beforeEach(()=>{vi.stubEnv('APS_F3D_ENABLED','true');vi.stubEnv('APS_CLIENT_ID','fixture-client');vi.stubEnv('APS_CLIENT_SECRET','fixture-secret');vi.stubEnv('APS_BUCKET_KEY','cadmium-fixture-bucket');});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
it('checks live format support before sending customer bytes to Autodesk',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(response({access_token:'test-token'})).mockResolvedValueOnce(response({formats:{step:['ipt']}}));vi.stubGlobal('fetch',fetcher);
  await expect(beginF3d(new Uint8Array([80,75,3,4]),'fixture.f3d')).rejects.toThrow('does not offer');expect(fetcher).toHaveBeenCalledTimes(2);
});
it('uses signed S3 upload followed by a STEP translation job',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(response({access_token:'test-token'})).mockResolvedValueOnce(response({formats:{step:['f3d']}})).mockResolvedValueOnce(response({bucketKey:'cadmium-fixture-bucket'})).mockResolvedValueOnce(response({urls:['https://signed.example/upload'],uploadKey:'fixture-upload'})).mockResolvedValueOnce(new Response('',{status:200})).mockResolvedValueOnce(response({objectId:'urn:adsk.objects:os.object:bucket/fixture.f3d'})).mockResolvedValueOnce(response({result:'success'}));vi.stubGlobal('fetch',fetcher);
  const urn=await beginF3d(new Uint8Array([80,75,3,4]),'fixture.f3d');expect(urn).toBe(Buffer.from('urn:adsk.objects:os.object:bucket/fixture.f3d').toString('base64url'));const body=JSON.parse(fetcher.mock.calls[6][1].body);expect(body.output.formats[0]).toEqual({type:'step',advanced:{applicationProtocol:'214'}});expect(fetcher.mock.calls[4][1].headers).toBeUndefined();
});
it('returns pending for an async translation and validates downloaded STEP bytes',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(response({access_token:'test-token'})).mockResolvedValueOnce(response({status:'inprogress'}));vi.stubGlobal('fetch',fetcher);await expect(pollF3d('fixture')).resolves.toEqual({status:'translating'});
  fetcher.mockReset().mockResolvedValueOnce(response({access_token:'test-token'})).mockResolvedValueOnce(response({status:'success',derivatives:[{children:[{role:'graphics',urn:'urn:model.step'}]}]})).mockResolvedValueOnce(response({url:'https://signed.example/download',cookies:{'CloudFront-Policy':'policy'}})).mockResolvedValueOnce(new Response('ISO-10303-21;\nHEADER;'));
  const result=await pollF3d('fixture');expect(result.status).toBe('ready');expect(result.bytes?.toString()).toContain('ISO-10303-21');
});
it('cleanup is idempotent for already removed derivatives/objects',async()=>{
  const fetcher=vi.fn().mockResolvedValueOnce(response({access_token:'test-token'})).mockResolvedValue(new Response('',{status:404}));vi.stubGlobal('fetch',fetcher);await expect(removeF3d('fixture.f3d','fixture')).resolves.toBeUndefined();
});
