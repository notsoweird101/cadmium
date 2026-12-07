import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import type { AdminCommand, AdminMember, AdminRoom, CadmiumAccess } from '../../src/lib/admin';

const loopback = 'http://127.0.0.1:5194';
const enabled = process.env.CADMIUM_TEST_ADMIN_UI === '1';
test.skip(!enabled, 'Requires a fixture preview: TEST_BASE_URL, NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SITE_URL set to http://127.0.0.1:5194; use a fake anon key.');

const viewerId = 'd4cc4fe1-bdba-4f27-8e66-91163a133ad3';
const targetId = 'd4cc4fe1-bdba-4f27-8e66-91163a133ad4';
const roomId = 'd4cc4fe1-bdba-4f27-8e66-91163a133ad5';

async function fixture(page: Page, baseURL: string | undefined) {
  if (baseURL !== loopback) throw new Error('The admin fixture only runs on its dedicated loopback preview.');
  const user = { id: viewerId, aud: 'authenticated', user_metadata: { username: 'Casey' }, app_metadata: {} };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const token = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: viewerId, exp: expiresAt })}.Zml4dHVyZQ`;
  const cookie = encode({ access_token: token, refresh_token: 'ui-fixture', expires_at: expiresAt, token_type: 'bearer', user });
  await page.context().addCookies([{ url: loopback, name: 'sb-127-auth-token', value: `base64-${cookie}`, sameSite: 'Lax' }]);
  // Never send the fake token, API writes, or fixture data to any network service.
  await page.route('**/*', route => new URL(route.request().url()).origin === loopback ? route.continue() : route.abort());
  await page.route('**/auth/v1/user', route => route.fulfill({ json: user }));
  await page.route('**/api/profile', route => route.fulfill({ json: { profile: null } }));

  const state: { access: CadmiumAccess | null; adminReads: number; commands: AdminCommand[]; denied: boolean } = {
    access: { role: 'admin', adminReady: true }, adminReads: 0, commands: [], denied: false,
  };
  const rooms: AdminRoom[] = [];
  const target: AdminMember = { id: targetId, username: 'Ada Maker', handle: 'ada', role: 'member' };
  const members: AdminMember[] = [
    { id: viewerId, username: 'Casey', handle: 'casey', role: 'admin' },
    ...Array.from({ length: 23 }, (_, i): AdminMember => ({ id: `1076d564-5b57-4a6d-a611-${String(i).padStart(12, '0')}`, username: `Maker ${i + 1}`, handle: `maker${i + 1}`, role: 'member' })),
    target,
  ];
  await page.route('**/api/access', route => state.access ? route.fulfill({ json: state.access }) :
    route.fulfill({ status: 503, json: { error: 'Administration is temporarily unavailable. Try again shortly.' } }));
  await page.route('**/api/admin**', route => {
    const request = route.request();
    if (state.denied) return route.fulfill({ status: 403, json: { error: 'An administrator session verified with MFA is required.' } });
    if (request.method() === 'POST') {
      const command = request.postDataJSON() as AdminCommand;
      state.commands.push(command);
      if (command.action === 'set-role') target.role = command.role;
      if (command.action === 'create-room') {
        if (command.name === 'General') return route.fulfill({ status: 409, json: { error: 'That room name is already in use. Choose another name.' } });
        const room: AdminRoom = { id: roomId, name: command.name, kind: 'team' };
        rooms.push(room);
        return route.fulfill({ status: 201, json: { room } });
      }
      return route.fulfill({ json: { ok: true } });
    }
    state.adminReads++;
    const query = new URL(request.url()).searchParams;
    if (query.get('view') === 'rooms') return route.fulfill({ json: { rooms } });
    const offset = Number(query.get('offset'));
    const search = (query.get('q') ?? '').replace(/^@/, '').toLowerCase();
    const matching = members.filter(member => !search || member.handle?.includes(search) || member.username.toLowerCase().includes(search));
    return route.fulfill({ json: { members: matching.slice(offset, offset + 24), offset, nextOffset: matching.length > offset + 24 ? offset + 24 : null } });
  });
  return state;
}

test('distinguishes access errors, non-admins and admin MFA step-up without leaking controls', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL);
  state.access = null;
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Could not check access' })).toBeVisible();
  state.access = { role: 'team_leader', adminReady: false };
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Administrator access only' })).toBeVisible();
  state.access = { role: 'admin', adminReady: false };
  await page.reload();
  await expect(page.getByRole('link', { name: 'Open Account security' })).toHaveAttribute('href', '/settings/security?next=/admin');
  await expect(page.getByRole('heading', { name: 'Verify this session' })).toBeVisible();
  expect(state.adminReads).toBe(0);
  state.access = { role: 'admin', adminReady: true };
  await page.getByRole('button', { name: 'Check access again' }).click();
  await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible();
});

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`admin workflow at ${viewport.width}px: search, page, confirm, and manage room access`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    const state = await fixture(page, baseURL);
    await page.goto('/admin');
    await page.getByRole('button', { name: /Casey \(you\)/ }).click();
    const role = page.getByLabel('Workspace role');
    await expect(role).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save role' })).toBeDisabled();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Page 2')).toBeVisible();
    await expect(page.getByRole('button', { name: /Ada Maker/ })).toBeVisible();
    await page.getByRole('button', { name: 'Previous' }).click();
    await expect(page.getByText('Page 1')).toBeVisible();
    await page.getByLabel('Find a member').fill('@ada');
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByRole('button', { name: /Ada Maker/ }).click();
    await expect(page.getByRole('heading', { name: 'Member access' })).toBeFocused();
    await role.selectOption('team_leader');
    const save = page.getByRole('button', { name: 'Save role' });
    await save.click();
    const dialog = page.getByRole('dialog', { name: 'Confirm role change' });
    await expect(dialog).toContainText('Ada Maker (@ada) from Member to Team leader');
    expect(state.commands).toHaveLength(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(save).toBeFocused();
    await save.click();
    await dialog.getByRole('button', { name: 'Confirm role change' }).click();
    await expect(page.getByText('Ada Maker now has the Team leader role.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Ada Maker.*Team leader/ })).toBeVisible();

    const name = page.getByLabel('Room name');
    const create = page.getByRole('button', { name: 'Create room' });
    await name.fill('General');
    await create.click();
    await expect(page.getByRole('main').getByRole('alert')).toHaveText('That room name is already in use. Choose another name.');
    await name.fill('Prototype review');
    await create.click();
    await expect(page.getByText('Private team room “Prototype review” was created.')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Private team room', exact: true })).toHaveValue(roomId);
    await page.getByRole('button', { name: 'Add membership' }).click();
    await expect(page.getByText('Ada Maker’s membership in “Prototype review” is now enabled.')).toBeVisible();
    await page.getByRole('button', { name: 'Remove membership' }).click();
    await expect(page.getByText('Ada Maker’s membership in “Prototype review” is now off.')).toBeVisible();
    expect(state.commands).toEqual([
      { action: 'set-role', userId: targetId, role: 'team_leader' },
      { action: 'create-room', name: 'General' },
      { action: 'create-room', name: 'Prototype review' },
      { action: 'set-membership', userId: targetId, roomId, enabled: true },
      { action: 'set-membership', userId: targetId, roomId, enabled: false },
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    if (process.env.CADMIUM_ADMIN_CAPTURE_DIR) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(process.env.CADMIUM_ADMIN_CAPTURE_DIR, `admin-${viewport.width}.png`), fullPage: true });
    }
    state.denied = true;
    await page.getByRole('button', { name: 'Add membership' }).click();
    await expect(page.getByRole('heading', { name: 'Admin access changed' })).toBeVisible();
    await expect(name).toHaveCount(0);
  });
}
