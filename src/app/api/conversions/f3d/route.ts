import { NextResponse } from 'next/server';
export const dynamic='force-dynamic';
// Retired intentionally. Old browser tabs must not be able to start cloud jobs.
export function GET(){return NextResponse.json({available:false,message:'Native F3D upload has been removed. Export STEP or GLB instead.'},{headers:{'Cache-Control':'no-store'}});}
export function POST(){return NextResponse.json({error:'F3D conversion has been removed. Export STEP or GLB instead.'},{status:410,headers:{'Cache-Control':'no-store'}});}
