import type { NextRequest } from 'next/server';
import { adminFailure, adminJson, adminSession, readAdminAccess, requireAdminRpc } from '@/lib/admin-api';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const { client } = await adminSession(request);
    const { data, error } = await client.rpc('cadmium_access');
    requireAdminRpc(error);
    return adminJson(readAdminAccess(data));
  } catch (error) { return adminFailure(error); }
}
