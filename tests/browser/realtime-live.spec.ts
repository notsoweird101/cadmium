import { test as base, expect, type APIResponse, type BrowserContext, type Page } from '@playwright/test';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const gateway = 'http://127.0.0.1:54321';
const liveTests = process.env.CADMIUM_TEST_LOCAL_REALTIME === '1';
type Account = Awaited<ReturnType<typeof signInFixture>>;

function ensureLoopback(site: string | undefined) {
  const dbUrl = new URL(process.env.DATABASE_URL ?? 'https://invalid');
  if (site !== 'http://localhost:5185' || process.env.NEXT_PUBLIC_SUPABASE_URL !== gateway
    || dbUrl.protocol !== 'postgres:' || dbUrl.hostname !== '127.0.0.1' || dbUrl.port !== '54322' || dbUrl.pathname !== '/postgres') {
    throw new Error('Live verification only runs against the disposable CADmium loopback stack.');
  }
  return { site, dbUrl };
}

async function ok<T = any>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()} ${new URL(response.url()).pathname}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function signInFixture(context: BrowserContext, site: string, key: string, email: string, password: string, uid: string) {
  const cookies = new Map<string, string>();
  const client = createServerClient(gateway, key, { cookies: {
    getAll: () => [...cookies].map(([name, value]) => ({ name, value })),
    setAll: entries => entries.forEach(({ name, value }) => value ? cookies.set(name, value) : cookies.delete(name)),
  } });
  async function sync() {
    // Seed the browser with cookies issued by the real GoTrue exchange. The
    // separate account-security browser suite drives the actual sign-in forms.
    await context.clearCookies();
    await context.addCookies([...cookies].map(([name, value]) => ({ name, value, url: site, sameSite: 'Lax' })));
  }
  const res = await client.auth.signInWithPassword({ email, password });
  expect(res.error?.message ?? null).toBeNull();
  await sync();
  return { client, context, uid, sync };
}

function currentCode(base32: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...base32.replace(/=+$/, '')].map(letter => alphabet.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(value => parseInt(value, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  return String((digest.readUInt32BE(digest.at(-1)! & 15) & 0x7fff_ffff) % 1_000_000).padStart(6, '0');
}

const test = base.extend<{ local: {
  site: string;
  db: pg.Client;
  account: (label: string, mobile?: boolean) => Promise<Account>;
  fixtureTag: string;
  trackRoom: (id: string) => void;
  trackObjects: (paths: string[]) => void;
} }>({
  local: async ({ browser, baseURL }, use) => {
    const { site, dbUrl } = ensureLoopback(baseURL);
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY, anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!serviceKey || !anon) throw new Error('Local service keys not configured.');
    const provider = createClient(gateway, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const db = new pg.Client({ connectionString: dbUrl.toString() });
    await db.connect();
    const accounts: { id: string; context: BrowserContext }[] = [], roomIds: string[] = [], paths: string[] = [];
    const fixtureTag = randomBytes(6).toString('hex');
    try {
      await use({ site, db, fixtureTag, trackRoom: id => roomIds.push(id), trackObjects: found => paths.push(...found), account: async (label, mobile = false) => {
        const email = `${label}-${fixtureTag}@cadmium.test`, password = `Strong${randomBytes(10).toString('hex')}7`;
        const { data, error } = await provider.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { username: label, role: 'admin' } });
        expect(error?.message ?? null).toBeNull();
        const context = await browser.newContext({ baseURL: site, viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 930 } });
        accounts.push({ id: data.user!.id, context });
        return signInFixture(context, site, anon, email, password, data.user!.id);
      } });
    } finally {
      await Promise.all(accounts.map(row => row.context.close()));
      if (paths.length) await provider.storage.from('models').remove(paths);
      if (roomIds.length) await db.query('delete from public.cadmium_rooms where id=any($1::uuid[])', [roomIds]);
      for (const item of accounts) await provider.auth.admin.deleteUser(item.id);
      await db.end();
    }
  },
});

test.skip(!liveTests, 'Set CADMIUM_TEST_LOCAL_REALTIME=1 with the isolated Supabase stack.');
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

function observeRealtime(page: Page) {
  const frames: string[] = [];
  page.on('websocket', socket => {
    if (!socket.url().includes('/realtime/v1/websocket')) return;
    socket.on('framereceived', value => frames.push(value.payload.toString()));
  });
  return frames;
}

test('two real browser sessions get encrypted chat over a private WebSocket and recover durable history', async ({ local, request }) => {
  const alice = await local.account('alice'), bob = await local.account('bob', true);
  const a = await alice.context.newPage(), b = await bob.context.newPage();
  const frames = observeRealtime(b);
  const errors: string[] = [];
  for (const p of [a, b]) p.on('pageerror', error => errors.push(error.message));
  await Promise.all([a.goto('/chat'), b.goto('/chat')]);
  await Promise.all([expect(a.getByText('Live updates', { exact: true })).toBeVisible(), expect(b.getByText('Live updates', { exact: true })).toBeVisible()]);
  const { rooms } = await ok(await alice.context.request.get('/api/chat'));
  const room = rooms.find((item: { kind: string }) => item.kind === 'general');
  expect((await request.get(`/api/chat/${room.id}`)).status()).toBe(401);
  const wrongInbox = bob.client.channel(`cadmium:user:${alice.uid}`, { config: { private: true } })
    .on('broadcast', { event: 'changed' }, () => {});
  const join = await new Promise<string>(resolve => wrongInbox.subscribe(status => resolve(status), 6000));
  await bob.client.removeChannel(wrongInbox);
  expect(join).toBe('CHANNEL_ERROR');
  const text = `Fit check ${local.fixtureTag}: ready for review.`;
  await a.getByLabel('Message', { exact: true }).fill(text);
  const started = performance.now();
  await a.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(b.getByText(text, { exact: true })).toBeVisible({ timeout: 6000 });
  console.log(`Desktop send → mobile-emulated text (single loopback smoke): ${Math.round(performance.now() - started)} ms`);
  expect(frames.some(frame => frame.includes('cadmium:room:') && frame.includes('changed'))).toBe(true);
  expect(frames.join('\n')).not.toContain(text);
  const history = await ok(await bob.context.request.get(`/api/chat/${room.id}`));
  const message = history.messages.find((row: { body: string }) => row.body === text);
  const stored = await local.db.query('select body from public.cadmium_messages where id=$1', [message.id]);
  expect(typeof stored.rows[0].body === 'string' && /^v1\./.test(stored.rows[0].body) && !stored.rows[0].body.includes(text)).toBe(true);
  expect((await bob.client.from('cadmium_messages').select('body')).error).toBeTruthy();
  expect((await bob.context.request.delete(`/api/chat/${room.id}`, { headers: { Origin: local.site }, data: { id: message.id } })).status()).toBe(403);
  await b.reload();
  await expect(b.getByText(text, { exact: true })).toBeVisible();
  expect(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(await b.getByRole('button', { name: 'Send', exact: true }).evaluate(button => button.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  expect(errors).toEqual([]);
  await a.evaluate(() => scrollTo(0, 0));
  await a.screenshot({ path: 'artifacts/verification/realtime/chat-desktop.png' });
  await b.screenshot({ path: 'artifacts/verification/realtime/chat-mobile.png' });
});

test('MFA-gated admins assign roles; a team leader can moderate just their assigned room', async ({ local }) => {
  const admin = await local.account('fixtureadmin'), leader = await local.account('fixtureleader'), member = await local.account('fixturemember');
  const changeRole = { action: 'set-role', userId: leader.uid, role: 'team_leader' };
  const headers = { Origin: local.site };
  expect(await ok(await member.context.request.get('/api/access'))).toEqual({ role: 'member', adminReady: false });
  expect((await member.context.request.post('/api/admin', { headers, data: changeRole })).status()).toBe(403);
  const enrolled = await admin.client.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'verification-fixture' });
  expect(enrolled.error?.message ?? null).toBeNull();
  const unverified = await admin.context.request.get('/api/access');
  expect((await ok(unverified)).adminReady).toBe(false);
  const totp = await admin.client.auth.mfa.challengeAndVerify({ factorId: enrolled.data!.id, code: currentCode(enrolled.data!.totp.secret) });
  expect(totp.error?.message ?? null).toBeNull();
  // Operator fixture only: bootstrap an enrolled account by UUID. No app
  // endpoint bypass is used for subsequent role or room writes.
  await local.db.query("insert into public.cadmium_roles (user_id,role) values ($1,'admin')", [admin.uid]);
  expect(await ok(await admin.context.request.get('/api/access'))).toEqual({ role: 'admin', adminReady: false });
  expect((await admin.context.request.post('/api/admin', { headers, data: changeRole })).status()).toBe(403);
  await admin.sync();
  expect(await ok(await admin.context.request.get('/api/access'))).toEqual({ role: 'admin', adminReady: true });
  const consolePage = await admin.context.newPage();
  await consolePage.goto('/admin');
  await consolePage.getByRole('button', { name: /fixtureleader/ }).click();
  await consolePage.getByLabel('Workspace role').selectOption('team_leader');
  await consolePage.getByRole('button', { name: 'Save role' }).click();
  await consolePage.getByRole('button', { name: 'Confirm role change' }).click();
  await expect(consolePage.getByText('Current role: Team leader.')).toBeVisible();
  expect(await ok(await leader.context.request.get('/api/access'))).toEqual({ role: 'team_leader', adminReady: false });
  expect((await leader.context.request.post('/api/admin', { headers, data: { ...changeRole, userId: member.uid } })).status()).toBe(403);
  const name = `Fixture design ${local.fixtureTag}`;
  const { room } = await ok(await admin.context.request.post('/api/admin', { headers, data: { action: 'create-room', name } }));
  local.trackRoom(room.id);
  const target = `/api/chat/${room.id}`;
  expect((await leader.context.request.get(target)).status()).toBe(404);
  const channel = leader.client.channel(`cadmium:room:${room.id}`, { config: { private: true } }).on('broadcast', { event: 'changed' }, () => {});
  const join = await new Promise<string>(resolve => channel.subscribe(status => resolve(status), 6000));
  await leader.client.removeChannel(channel);
  expect(join).toBe('CHANNEL_ERROR');
  async function grant(account: Account, enabled: boolean) {
    await ok(await admin.context.request.post('/api/admin', { headers, data: { action: 'set-membership', enabled, roomId: room.id, userId: account.uid } }));
  }
  await grant(member, true);
  await grant(leader, true);
  await consolePage.reload();
  await consolePage.getByRole('button', { name: /fixtureleader/ }).click();
  await consolePage.getByRole('combobox', { name: 'Private team room', exact: true }).selectOption(room.id);
  await consolePage.evaluate(() => scrollTo(0, 0));
  await consolePage.screenshot({ path: 'artifacts/verification/realtime/admin-desktop.png' });
  const messageId = randomUUID();
  const put = { id: messageId, body: `Team review ${local.fixtureTag}` };
  await ok(await member.context.request.post(target, { headers, data: put }));
  await ok(await member.context.request.post(target, { headers, data: put }));
  expect((await ok(await leader.context.request.get(target))).messages).toHaveLength(1);
  await ok(await leader.context.request.delete(target, { headers, data: { id: messageId } }));
  expect((await ok(await member.context.request.get(target))).messages[0]).toMatchObject({ deleted: true, body: null });
  await grant(leader, false);
  expect((await leader.context.request.get(target)).status()).toBe(404);
  const audit = await local.db.query('select action from public.cadmium_audit_log where actor_id = $1 or room_id = $2', [admin.uid, room.id]);
  expect(audit.rows.map(x => x.action)).toEqual(expect.arrayContaining(['role_changed', 'room_created', 'membership_enabled', 'message_removed', 'membership_disabled']));
});

test('Storage finalization alerts the uploader and follower live, without leaking private models or duplicating retries', async ({ local }) => {
  const owner = await local.account('uploader'), follower = await local.account('follower', true);
  const handle = `maker_${local.fixtureTag}`;
  const headers = { Origin: local.site };
  await ok(await owner.context.request.patch('/api/profile', { headers, data: { handle, username: 'CAD reviewer', bio: '' } }));
  await ok(await follower.context.request.post(`/api/people/${handle}`, { headers }));
  const a = await owner.context.newPage(), b = await follower.context.newPage();
  const receiverFrames = observeRealtime(b);
  await Promise.all([a.goto('/chat'), b.goto('/chat')]);
  const bell = (page: Page) => page.getByRole('button', { name: /^Notifications(?:,|$)/ });
  await Promise.all([bell(a).click(), bell(b).click()]);
  await Promise.all([expect(a.getByText('Live', { exact: true })).toBeVisible(), expect(b.getByText('Live', { exact: true })).toBeVisible()]);
  const glb = await readFile('public/models/ball-bearing.glb');
  const png = await readFile('public/images/ball-bearing.png');
  const originClient = createClient(gateway, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } });
  const post = (data: object) => owner.context.request.post('/api/uploads', { headers, data });
  async function transfer(title: string, visibility: string, revisionOf?: string) {
    const reserve = await ok(await post({ action: 'reserve', files: [{ name: 'bearing.glb', size: glb.length }], revisionOf }));
    const complete = { action: 'finalize', id: reserve.id, title, visibility, tri_count: 1000, part_count: 12, bbox: [100, 100, 26] };
    expect((await post(complete)).status()).toBe(400); // no stored bytes, no completion
    local.trackObjects(Object.values<{ path: string; token: string }>(reserve.uploads).map(item => item.path));
    for (const [kind, item] of Object.entries<{ path: string; token: string }>(reserve.uploads)) {
      const result = await originClient.storage.from('models').uploadToSignedUrl(item.path, item.token, kind === 'thumbnail' ? png : glb, {
        contentType: kind === 'thumbnail' ? 'image/png' : 'model/gltf-binary',
      });
      expect(result.error?.message ?? null).toBeNull();
    }
    const receipt = await Promise.all([post(complete).then(ok<{ id: string; versionId: string }>), post(complete).then(ok<{ id: string; versionId: string }>)]);
    expect(receipt[0]).toEqual(receipt[1]);
    return receipt[0];
  }
  const title = `Public bearing ${local.fixtureTag}`;
  const published = await transfer(title, 'public');
  await expect(a.getByRole('region', { name: 'Notification inbox' }).getByText(title, { exact: true })).toBeVisible({ timeout: 6000 });
  await expect(b.getByRole('region', { name: 'Notification inbox' }).getByText(title, { exact: true })).toBeVisible({ timeout: 6000 });
  expect(receiverFrames.some(frame => frame.includes('cadmium:user:') && frame.includes('changed'))).toBe(true);
  expect(receiverFrames.join('\n')).not.toContain(title);
  const following = await ok(await follower.context.request.get('/api/notifications'));
  expect(following.items).toHaveLength(1);
  expect(following.items[0]).toMatchObject({ kind: 'following_posted', modelId: published.id });
  const own = await ok(await owner.context.request.get('/api/notifications'));
  await ok(await follower.context.request.patch('/api/notifications', { headers, data: { ids: [own.items[0].id] } }));
  expect((await ok(await owner.context.request.get('/api/notifications'))).unread).toBe(1);
  await a.screenshot({ path: 'artifacts/verification/realtime/inbox-desktop.png' });
  await b.screenshot({ path: 'artifacts/verification/realtime/inbox-mobile.png' });
  await b.getByRole('button', { name: 'Mark page read' }).click();
  await expect(bell(b)).toHaveAccessibleName('Notifications');
  expect((await ok(await follower.context.request.get('/api/notifications'))).unread).toBe(0);
  // The inbox survives while a recipient is disconnected.
  await b.close();
  await transfer(title, 'public', published.id);
  const reopened = await follower.context.newPage();
  await reopened.goto('/chat');
  await expect(bell(reopened)).toHaveAccessibleName('Notifications, 1 unread');
  const hidden = await transfer(`Private bearing ${local.fixtureTag}`, 'private');
  const filtered = await ok(await follower.context.request.get('/api/notifications'));
  expect(filtered.items.map((item: { modelId: string }) => item.modelId)).toEqual([published.id, published.id]);
  expect((await ok(await owner.context.request.get('/api/notifications'))).items[0].modelId).toBe(hidden.id);
  const hide = await owner.client.from('models').update({ visibility: 'unlisted' }).eq('id', published.id);
  expect(hide.error?.message ?? null).toBeNull();
  expect((await ok(await follower.context.request.get('/api/notifications'))).items).toEqual([]);
});
