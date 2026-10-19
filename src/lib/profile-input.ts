export type PublicProfile = { id: string; handle: string | null; username: string; avatar_url?: string | null; bio: string };
const reserved = new Set(['admin','administrator','api','auth','cadmium','support','settings','people','system']);
export function profileInput(body: any) {
  const handle = typeof body.handle === 'string' ? body.handle.trim().toLowerCase() : '';
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const bio = typeof body.bio === 'string' ? body.bio.trim() : '';
  if (!/^[a-z][a-z0-9_]{2,29}$/.test(handle) || reserved.has(handle)) throw new Error('Choose an available username: 3–30 letters, digits or underscores, starting with a letter.');
  if (!username || username.length > 60 || /[\u0000-\u001f]/.test(username)) throw new Error('Display name must have 1–60 characters.');
  if (bio.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(bio)) throw new Error('Bio must have at most 500 characters.');
  return { handle, username, bio };
}
