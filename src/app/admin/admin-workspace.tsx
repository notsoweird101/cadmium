'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowRight, ChevronLeft, ChevronRight, LockKeyhole, Plus, Search, ShieldCheck, UsersRound } from 'lucide-react';
import { PlatformHeader } from '@/components/platform-header';
import { useApp } from '@/components/providers';
import { ADMIN_TEXT_LIMIT, ADMIN_PAGE_SIZE, ADMIN_VIEWER_HEADER, isCadmiumRole, roleLabels, validAdminText } from '@/lib/admin';
import type { AdminCommand, AdminMember, AdminMembersPage, AdminRoom, AdminRooms, CadmiumAccess, CadmiumRole } from '@/lib/admin';
import { authSignInPath } from '@/lib/auth-redirect';
import { backendConfigured } from '@/lib/supabase';
import styles from './admin.module.css';

const signIn = authSignInPath('/admin');
const security = '/settings/security?next=/admin';
const roles = Object.keys(roleLabels).filter(isCadmiumRole);

class AdminResponseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function adminRequest<T>(path: string, viewerId: string, options: { signal?: AbortSignal; command?: AdminCommand } = {}): Promise<T> {
  const { signal, command } = options;
  const response = await fetch(path, {
    signal, cache: 'no-store', credentials: 'same-origin',
    headers: { [ADMIN_VIEWER_HEADER]: viewerId, ...(command ? { 'Content-Type': 'application/json' } : {}) },
    ...(command ? { method: 'POST', body: JSON.stringify(command) } : {}),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    throw new AdminResponseError(response.status, typeof body?.error === 'string' ? body.error : 'The request could not be completed. Try again.');
  }
  return body as T;
}

function responseError(error: unknown) {
  return error instanceof AdminResponseError ? error : new AdminResponseError(0, 'Could not connect to CADmium. Try again.');
}

function useAdminRead<T>(path: string, viewerId: string) {
  const [revision, setRevision] = useState(0);
  const key = `${viewerId}:${revision}:${path}`;
  const [settled, setSettled] = useState<{ key: string; data?: T; error?: AdminResponseError }>();
  useEffect(() => {
    const controller = new AbortController();
    adminRequest<T>(path, viewerId, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setSettled({ key, data }); },
      error => { if (!controller.signal.aborted) setSettled({ key, error: responseError(error) }); },
    );
    return () => controller.abort();
  }, [key, path, viewerId]);
  return { result: settled?.key === key ? settled : undefined, reload: () => setRevision(value => value + 1) };
}

function accessDenied(error?: AdminResponseError) { return error?.status === 401 || error?.status === 403; }
function memberName(member: AdminMember) { return member.username || (member.handle ? `@${member.handle}` : 'CADmium member'); }

function GateCard({ title, text, error, children }: { title: string; text: string; error?: boolean; children?: ReactNode }) {
  return <section className={`${styles.card} ${styles.gate}`} aria-labelledby="admin-state">
    <div className={styles.icon}><LockKeyhole size={20} aria-hidden="true" /></div>
    <h2 id="admin-state">{title}</h2>
    <p role={error ? 'alert' : undefined}>{text}</p>
    {children && <div className={styles.actions}>{children}</div>}
  </section>;
}

export function AdminWorkspace() {
  const { user, authReady } = useApp();
  return <div className={styles.shell}>
    <a className="skip-link" href="#admin-main">Skip to administration</a>
    <div className={styles.header}><PlatformHeader /></div>
    <main id="admin-main" className={styles.page} tabIndex={-1}>
      <div className={styles.intro}>
        <span className={`eyebrow ${styles.kicker}`}><span className="orange-line" /> Workspace access</span>
        <h1>Administration</h1>
        <p>Manage member roles and control access to private team rooms.</p>
      </div>
      {!authReady ? <p className={styles.card} role="status">Checking your session…</p> : user ? <AccessGate key={user.id} viewerId={user.id} /> : backendConfigured ?
        <GateCard title="Sign in to continue" text="You need a CADmium account with administrator access.">
          <Link className="button primary" href={signIn}>Sign in <ArrowRight size={16} aria-hidden="true" /></Link>
        </GateCard> : <GateCard title="Accounts are unavailable" text="The CADmium account service is not configured." error>
          <Link className="button secondary" href="/explore">Explore the samples</Link>
        </GateCard>}
    </main>
  </div>;
}

function AccessGate({ viewerId }: { viewerId: string }) {
  const { result, reload } = useAdminRead<CadmiumAccess>('/api/access', viewerId);
  const [blocked, setBlocked] = useState(false);
  const onBlocked = useCallback(() => setBlocked(true), []);
  const recheck = () => { setBlocked(false); reload(); };
  if (blocked) return <GateCard title="Admin access changed" text="The last request was not authorized. Check your current session before making more changes." error>
    <button className="button primary" onClick={recheck}>Check access again</button>
  </GateCard>;
  if (!result) return <p className={styles.card} role="status">Checking administrator access…</p>;
  if (result.error) return result.error.status === 401 ? <GateCard title="Sign in to continue" text={result.error.message} error>
    <Link className="button primary" href={signIn}>Sign in</Link>
  </GateCard> : <GateCard title="Could not check access" text={result.error.message} error>
    <button className="button primary" onClick={recheck}>Try again</button>
  </GateCard>;
  if (result.data?.role !== 'admin') return <GateCard title="Administrator access only" text="Your account does not have the administrator role. Contact an administrator if you need access.">
    <Link className="button secondary" href="/dashboard">Back to your workspace</Link>
  </GateCard>;
  if (!result.data.adminReady) return <GateCard title="Verify this session" text="You have the administrator role. Verify with your authenticator in Account security before making changes.">
    <Link className="button primary" href={security}>Open Account security <ArrowRight size={16} aria-hidden="true" /></Link>
    <button className="button secondary" onClick={recheck}>Check access again</button>
  </GateCard>;
  return <AdminControls viewerId={viewerId} onBlocked={onBlocked} />;
}

type Area = 'role' | 'membership' | 'room';
type Feedback = { area: Area; tone: 'error' | 'success'; text: string };
type RoleChange = { member: AdminMember; role: CadmiumRole };

function Notice({ feedback }: { feedback?: Feedback | null }) {
  return feedback ? <p className={`${styles.feedback} ${feedback.tone === 'error' ? styles.error : ''}`}
    role={feedback.tone === 'error' ? 'alert' : 'status'}>{feedback.text}</p> : null;
}

function AdminControls({ viewerId, onBlocked }: { viewerId: string; onBlocked: () => void }) {
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [searchError, setSearchError] = useState('');
  const [selection, setSelection] = useState<AdminMember | null>(null);
  const [draftRole, setDraftRole] = useState<CadmiumRole | null>(null);
  const [roomId, setRoomId] = useState('');
  const [roomName, setRoomName] = useState('');
  const [confirmation, setConfirmation] = useState<RoleChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const writing = useRef(false);
  const memberHeading = useRef<HTMLHeadingElement>(null);
  const members = useAdminRead<AdminMembersPage>(`/api/admin?${new URLSearchParams({ q: query, offset: String(offset) })}`, viewerId);
  const teamRooms = useAdminRead<AdminRooms>('/api/admin?view=rooms', viewerId);
  const denied = accessDenied(members.result?.error) || accessDenied(teamRooms.result?.error);
  useEffect(() => { if (denied) onBlocked(); }, [denied, onBlocked]);
  useEffect(() => { if (feedback?.area === 'role' && feedback.tone === 'success') memberHeading.current?.focus(); }, [feedback]);

  const page = members.result?.data;
  const rooms = teamRooms.result?.data?.rooms;
  const member = page?.members.find(row => row.id === selection?.id) ?? selection;
  const room = rooms?.find(item => item.id === roomId);
  const currentDraft = draftRole ?? member?.role ?? 'member';
  const self = member?.id === viewerId;
  const roleFeedback = feedback?.area === 'role' ? feedback : null;

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validAdminText(searchInput)) { setSearchError('Use up to 80 characters without control characters.'); return; }
    setSearchError('');
    const next = searchInput.trim();
    if (query === next && offset === 0) members.reload();
    else { setQuery(next); setOffset(0); }
  }

  function selectMember(row: AdminMember) {
    setSelection(row);
    setDraftRole(null);
    setFeedback(value => value?.area === 'room' ? value : null);
    memberHeading.current?.focus();
  }

  async function perform<T>(area: Area, command: AdminCommand, completed: (value: T) => string) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const value = await adminRequest<T>('/api/admin', viewerId, { command });
      setFeedback({ area, tone: 'success', text: completed(value) });
    } catch (error) {
      const failure = responseError(error);
      if (accessDenied(failure)) onBlocked();
      else setFeedback({ area, tone: 'error', text: failure.message });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function confirmRole() {
    if (!confirmation) return;
    const { member: target, role } = confirmation;
    void perform('role', { action: 'set-role', userId: target.id, role }, () => {
      setConfirmation(null);
      setDraftRole(null);
      setSelection({ ...target, role });
      members.reload();
      return `${memberName(target)} now has the ${roleLabels[role]} role.`;
    });
  }

  function createRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validAdminText(roomName) || !roomName.trim()) {
      setFeedback({ area: 'room', tone: 'error', text: 'Enter a room name between 1 and 80 characters without control characters.' });
      return;
    }
    void perform<{ room: AdminRoom }>('room', { action: 'create-room', name: roomName.trim() }, ({ room: created }) => {
      setRoomName('');
      setRoomId(created.id);
      teamRooms.reload();
      return `Private team room “${created.name}” was created.`;
    });
  }

  function setMembership(enabled: boolean) {
    if (!member || !room) return;
    void perform('membership', { action: 'set-membership', roomId: room.id, userId: member.id, enabled }, () =>
      `${memberName(member)}’s membership in “${room.name}” is now ${enabled ? 'enabled' : 'off'}.`);
  }

  if (denied) return <p className={styles.card} role="status">Rechecking access…</p>;
  return <>
    <div className={styles.session}>
      <span className={styles.badge}><ShieldCheck size={16} aria-hidden="true" /> MFA verified</span>
      <span>Administrator session</span>
      <a className={styles.inlineLink} href="#admin-rooms-title">Create a team room <ArrowRight size={15} aria-hidden="true" /></a>
    </div>
    <div className={styles.grid}>
      <section className={styles.card} aria-labelledby="admin-members-title">
        <div className={styles.sectionIntro}>
          <div className={styles.icon}><UsersRound size={20} aria-hidden="true" /></div>
          <div><h2 id="admin-members-title">Members</h2><p>Search active accounts and select a member to manage their access.</p></div>
        </div>
        <form className={styles.form} role="search" aria-label="Member directory" onSubmit={search}>
          <label htmlFor="admin-search">Find a member</label>
          <div className={styles.formLine}>
            <input id="admin-search" type="search" placeholder="Name, @handle, or account ID" maxLength={ADMIN_TEXT_LIMIT * 2}
              value={searchInput} onChange={event => { setSearchInput(event.target.value); setSearchError(''); }} disabled={busy} />
            <button className="button secondary" type="submit" disabled={busy}><Search size={16} aria-hidden="true" /> Search</button>
          </div>
          {searchError && <p className={`${styles.feedback} ${styles.error}`} role="alert">{searchError}</p>}
        </form>
        {!members.result ? <p role="status">Loading members…</p> : members.result.error ? <>
          <p role="alert" className={`${styles.feedback} ${styles.error}`}>{members.result.error.message}</p>
          <div className={styles.actions}><button className="button secondary" onClick={members.reload}>Retry members</button></div>
        </> : page && <>
          <p className={styles.resultSummary} role="status">{page.members.length ? `Showing members ${page.offset + 1}–${page.offset + page.members.length}` :
            offset ? 'No more members for this search.' : query ? 'No members match this search.' : 'No active members found.'}</p>
          {page.members.length > 0 && <ul className={styles.members}>
            {page.members.map(row => <li key={row.id}>
              <button type="button" className={styles.memberRow} aria-pressed={row.id === member?.id} disabled={busy} onClick={() => selectMember(row)}>
                <span className={styles.identity}><strong>{memberName(row)}{row.id === viewerId ? ' (you)' : ''}</strong>
                  <small>{row.handle ? `@${row.handle}` : row.id}</small></span>
                <span className={styles.role}>{roleLabels[row.role]}</span><ChevronRight size={16} aria-hidden="true" />
              </button>
            </li>)}
          </ul>}
        </>}
        <nav className={styles.pagination} aria-label="Member pages">
          <button className="button secondary" type="button" disabled={!offset || busy} onClick={() => setOffset(Math.max(0, offset - ADMIN_PAGE_SIZE))}>
            <ChevronLeft size={16} aria-hidden="true" /> Previous
          </button>
          <span>Page {Math.floor(offset / ADMIN_PAGE_SIZE) + 1}</span>
          <button className="button secondary" type="button" disabled={page?.nextOffset == null || busy} onClick={() => { if (page?.nextOffset != null) setOffset(page.nextOffset); }}>
            Next <ChevronRight size={16} aria-hidden="true" />
          </button>
        </nav>
      </section>
      <aside className={styles.tools} aria-label="Administration tools">
        <section className={styles.card} aria-labelledby="admin-member-title">
          <div className={styles.sectionIntro}>
            <div className={styles.icon}><ShieldCheck size={20} aria-hidden="true" /></div>
            <div><h2 id="admin-member-title" ref={memberHeading} tabIndex={-1}>Member access</h2><p>Update a role or set room membership.</p></div>
          </div>
          {!member ? <p className={styles.empty}>Select someone from the member directory.</p> : <>
            <div className={styles.selected}><strong>{memberName(member)}{self ? ' (you)' : ''}</strong>
              <span>{member.handle ? `@${member.handle}` : member.id}</span></div>
            <form className={styles.form} onSubmit={event => {
              event.preventDefault();
              if (!self && currentDraft !== member.role) {
                setFeedback(null);
                setConfirmation({ member, role: currentDraft });
              }
            }}>
              <label htmlFor="admin-role">Workspace role</label>
              <div className={styles.formLine}>
                <select id="admin-role" value={currentDraft} disabled={self || busy} aria-describedby="admin-role-help" onChange={event => {
                  if (isCadmiumRole(event.target.value)) setDraftRole(event.target.value);
                  setFeedback(value => value?.area === 'role' ? null : value);
                }}>
                  {roles.map(role => <option value={role} key={role}>{roleLabels[role]}</option>)}
                </select>
                <button className="button secondary" type="submit" disabled={self || busy || currentDraft === member.role}>Save role</button>
              </div>
              <p id="admin-role-help" className={styles.hint}>{self ? 'You cannot change your own administrator role.' : `Current role: ${roleLabels[member.role]}.`}</p>
              {!confirmation && <Notice feedback={roleFeedback} />}
            </form>
            <div className={styles.membership}>
              <h3>Room membership</h3>
              <p className={styles.hint}>General is automatic. MFA-verified administrators can access private rooms without explicit membership.</p>
              {!teamRooms.result ? <p role="status">Loading private rooms…</p> : !rooms ?
                <a className={styles.inlineLink} href="#admin-rooms-title">See room list status</a> : !rooms.length ?
                  <p>No private rooms yet. <a className={styles.inlineLink} href="#admin-rooms-title">Create one below.</a></p> : <>
                    <div className={styles.form}>
                      <label htmlFor="admin-room">Private team room</label>
                      <select id="admin-room" value={room?.id ?? ''} disabled={busy} onChange={event => {
                        setRoomId(event.target.value);
                        setFeedback(value => value?.area === 'membership' ? null : value);
                      }}>
                        <option value="">Choose a room</option>
                        {rooms.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                      </select>
                    </div>
                    <div className={styles.actions}>
                      <button type="button" className="button primary" disabled={!room || busy} onClick={() => setMembership(true)}>Add membership</button>
                      <button type="button" className="button secondary" disabled={!room || busy} onClick={() => setMembership(false)}>Remove membership</button>
                    </div>
                    <p className={styles.hint}>Sets membership for this member and room. Existing room rosters are not shown.</p>
                  </>}
              <Notice feedback={feedback?.area === 'membership' ? feedback : null} />
            </div>
          </>}
        </section>
        <section className={styles.card} aria-labelledby="admin-rooms-title">
          <div className={styles.sectionIntro}>
            <div className={styles.icon}><LockKeyhole size={20} aria-hidden="true" /></div>
            <div><h2 id="admin-rooms-title" tabIndex={-1}>Private team rooms</h2><p>New rooms start with no assigned members.</p></div>
          </div>
          {teamRooms.result?.error && <>
            <p role="alert" className={`${styles.feedback} ${styles.error}`}>{teamRooms.result.error.message}</p>
            <div className={styles.actions}><button className="button secondary" onClick={teamRooms.reload}>Retry rooms</button></div>
          </>}
          <form className={styles.form} onSubmit={createRoom}>
            <label htmlFor="admin-room-name">Room name</label>
            <div className={styles.formLine}>
              <input id="admin-room-name" placeholder="e.g. Prototype review" maxLength={ADMIN_TEXT_LIMIT * 2}
                required value={roomName} onChange={event => setRoomName(event.target.value)} disabled={busy} />
              <button className="button primary" type="submit" disabled={busy}><Plus size={16} aria-hidden="true" /> Create room</button>
            </div>
            <Notice feedback={feedback?.area === 'room' ? feedback : null} />
          </form>
        </section>
      </aside>
    </div>
    {confirmation && <RoleConfirmation change={confirmation} busy={busy} feedback={roleFeedback} onConfirm={confirmRole}
      onCancel={() => { setConfirmation(null); setFeedback(null); }} />}
  </>;
}

function RoleConfirmation({ change, busy, feedback, onConfirm, onCancel }: {
  change: RoleChange; busy: boolean; feedback: Feedback | null; onConfirm: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const before = document.activeElement;
    dialog.showModal();
    return () => { dialog.close(); if (before instanceof HTMLElement) before.focus(); };
  }, []);
  const { member, role } = change;
  return <dialog ref={ref} className={styles.dialog} aria-labelledby="confirm-role-title" aria-describedby="confirm-role-detail" onCancel={event => {
    event.preventDefault();
    if (!busy) onCancel();
  }}>
    <h2 id="confirm-role-title">Confirm role change</h2>
    <p id="confirm-role-detail">Change {memberName(member)}{member.handle ? ` (@${member.handle})` : ` (${member.id})`} from <strong>{roleLabels[member.role]}</strong> to <strong>{roleLabels[role]}</strong>?</p>
    <Notice feedback={feedback} />
    <div className={styles.actions}>
      <button type="button" className="button secondary" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="button" className="button primary" disabled={busy} onClick={onConfirm}>{busy ? 'Saving…' : 'Confirm role change'}</button>
    </div>
  </dialog>;
}
