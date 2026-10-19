import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Liveness only: no credentials, user data, or remote DB requests. A Supabase
// outage must not trigger a container restart storm. Use integration monitoring
// for Auth/Storage/PostgREST readiness (see DOCKER.md).
export function GET() {
  return NextResponse.json({ status: 'ok', service: 'cadmium' }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
