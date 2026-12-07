export const roleLabels = { admin: 'Administrator', member: 'Member', team_leader: 'Team leader' } as const;
export type CadmiumRole = keyof typeof roleLabels;
export type CadmiumAccess = { role: CadmiumRole; adminReady: boolean };

export const ADMIN_PAGE_SIZE = 24;
export const ADMIN_MAX_OFFSET = 10_000;
export const ADMIN_TEXT_LIMIT = 80;
export const ADMIN_VIEWER_HEADER = 'X-Cadmium-Admin-Viewer';

export type AdminMember = { id: string; username: string; handle: string | null; role: CadmiumRole };
export type AdminRoom = { id: string; name: string; kind: 'team' };
export type AdminMembersPage = { members: AdminMember[]; offset: number; nextOffset: number | null };
export type AdminRooms = { rooms: AdminRoom[] };
export type AdminCommand =
  | { action: 'set-role'; userId: string; role: CadmiumRole }
  | { action: 'create-room'; name: string }
  | { action: 'set-membership'; roomId: string; userId: string; enabled: boolean };

export function isCadmiumRole(value: unknown): value is CadmiumRole {
  return value === 'admin' || value === 'member' || value === 'team_leader';
}

export function validAdminText(value: string) {
  // PostgreSQL counts code points, not UTF-16 units. Reject controls and lone surrogates.
  return value.length <= ADMIN_TEXT_LIMIT * 2 && [...value].length <= ADMIN_TEXT_LIMIT && !/[\p{Cc}\p{Cs}]/u.test(value);
}
