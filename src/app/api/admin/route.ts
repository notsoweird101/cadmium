import type { NextRequest } from 'next/server';
import {
  AdminRequestError, adminFailure, adminJson, adminReadQuery, adminSession, readAdminCommand,
  readAdminMembers, readAdminRooms, readCreatedRoom, requireAdminRpc, requireAdminWriteSuccess,
} from '@/lib/admin-api';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const query = adminReadQuery(request.nextUrl.searchParams);
    const { client } = await adminSession(request);
    if (query.view === 'rooms') {
      const { data, error } = await client.rpc('cadmium_rooms');
      requireAdminRpc(error);
      return adminJson({ rooms: readAdminRooms(data) });
    }
    const { data, error } = await client.rpc('cadmium_admin_members', { p_query: query.query, p_offset: query.offset });
    requireAdminRpc(error);
    return adminJson(readAdminMembers(data, query.offset));
  } catch (error) { return adminFailure(error); }
}

export async function POST(request: NextRequest) {
  try {
    const command = await readAdminCommand(request);
    const { client, viewerId } = await adminSession(request);
    // SQL independently verifies live account, admin role and AAL2 on every mutation.
    if (command.action === 'set-role') {
      if (command.userId === viewerId) throw new AdminRequestError(409, 'You cannot change your own role.');
      const { data, error } = await client.rpc('cadmium_set_role', { p_user: command.userId, p_role: command.role });
      requireAdminRpc(error, command.action);
      requireAdminWriteSuccess(data);
      return adminJson({ ok: true });
    }
    if (command.action === 'create-room') {
      const { data, error } = await client.rpc('cadmium_admin_room', { p_name: command.name });
      requireAdminRpc(error, command.action);
      return adminJson({ room: readCreatedRoom(data) }, 201);
    }
    const { data, error } = await client.rpc('cadmium_admin_membership', { p_room: command.roomId, p_user: command.userId, p_enabled: command.enabled });
    requireAdminRpc(error, command.action);
    requireAdminWriteSuccess(data);
    return adminJson({ ok: true });
  } catch (error) { return adminFailure(error); }
}
