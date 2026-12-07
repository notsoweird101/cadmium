'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Bell, Box, Check, ChevronLeft, ChevronRight, Radio, X } from 'lucide-react';
import { usePathname } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { INBOX_INVALIDATE, INBOX_VIEWER_HEADER, invalidateInbox, type InboxPage, type ModelNotification } from '@/lib/notifications';
import { useApp } from './providers';

type Snapshot = { owner: string; page: InboxPage | null; live: boolean; error: boolean; revision: number; liveChange: number };
const InboxContext = createContext<Snapshot | null>(null);
export const useLiveInbox = () => useContext(InboxContext);

async function readInbox(owner: string, signal: AbortSignal, before: number | null = null): Promise<InboxPage> {
  const response = await fetch(`/api/notifications${before === null ? '' : `?before=${before}`}`, {
    cache: 'no-store', signal, headers: { [INBOX_VIEWER_HEADER]: owner },
  });
  if (!response.ok) throw new Error('Could not refresh notifications.');
  return response.json();
}

export function LiveInboxProvider({ children }: { children: ReactNode }) {
  const owner = useApp().user?.id;
  const [current, setCurrent] = useState<Snapshot | null>(null);
  useEffect(() => {
    const client = supabase();
    if (!owner || !client) { setCurrent(null); return; }
    const abort = new AbortController();
    const initial: Snapshot = { owner, page: null, live: false, error: false, revision: 0, liveChange: 0 };
    setCurrent(initial);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let needsRefresh = false;

    function update(make: (snapshot: Snapshot) => Snapshot) {
      if (!abort.signal.aborted) setCurrent(previous => make(previous?.owner === initial.owner ? previous! : initial));
    }
    function schedule() {
      if (timer || abort.signal.aborted || !navigator.onLine) return;
      timer = setTimeout(() => { timer = undefined; void load(); }, 120);
    }
    async function load() {
      if (loading) { needsRefresh = true; return; }
      loading = true;
      try {
        const page = await readInbox(initial.owner, AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]));
        update(old => ({ ...old, page, error: false, revision: old.revision + 1 }));
      } catch {
        update(old => ({ ...old, page: null, error: true, revision: old.revision + 1 }));
      } finally {
        loading = false;
        if (needsRefresh) { needsRefresh = false; schedule(); }
      }
    }
    const channel = client.channel(`cadmium:user:${owner}`, { config: { private: true } })
      .on('broadcast', { event: 'changed' }, () => {
        update(old => ({ ...old, liveChange: old.liveChange + 1 }));
        schedule();
      })
      .subscribe(status => {
        update(old => ({ ...old, live: status === 'SUBSCRIBED' }));
        if (status === 'SUBSCRIBED') schedule(); // close the fetch-before-join gap
      });
    const whenVisible = () => { if (document.visibilityState === 'visible') schedule(); };
    const offline = () => update(old => ({ ...old, live: false }));
    // Even a healthy socket can miss a signal. Also recheck model visibility
    // and follow/block state periodically rather than trusting cached titles.
    const backfill = setInterval(whenVisible, 30_000);
    window.addEventListener('focus', whenVisible);
    window.addEventListener('online', schedule);
    window.addEventListener('offline', offline);
    window.addEventListener(INBOX_INVALIDATE, schedule);
    document.addEventListener('visibilitychange', whenVisible);
    schedule();
    return () => {
      abort.abort();
      clearTimeout(timer);
      clearInterval(backfill);
      window.removeEventListener('focus', whenVisible);
      window.removeEventListener('online', schedule);
      window.removeEventListener('offline', offline);
      window.removeEventListener(INBOX_INVALIDATE, schedule);
      document.removeEventListener('visibilitychange', whenVisible);
      void client.removeChannel(channel);
    };
  }, [owner]);
  return <InboxContext.Provider value={current?.owner === owner ? current : null}>{children}</InboxContext.Provider>;
}

function notificationPath(item: ModelNotification) {
  return `/model/${item.modelId}${item.versionId ? `?version=${item.versionId}` : ''}`;
}

export function NotificationBell() {
  const inbox = useLiveInbox();
  const owner = useApp().user?.id;
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { setOpen(false); }, [owner, pathname]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  if (!owner) return null;
  const unread = inbox?.page?.unread ?? 0;
  return <div className="cadmium-bell" ref={root}>
    <button ref={trigger} className="icon-button cadmium-bell-trigger" aria-label={`Notifications${unread ? `, ${unread >= 100 ? '99 plus' : unread} unread` : ''}`}
      aria-expanded={open} aria-controls={open ? 'cadmium-inbox' : undefined} onClick={() => { setOpen(!open); if (!open) invalidateInbox(); }}>
      <Bell size={18} aria-hidden="true" />
      {unread > 0 && <span className="cadmium-bell-count" aria-hidden="true">{unread >= 100 ? '99+' : unread}</span>}
    </button>
    <span className="sr-only" role="status">{unread > 0 ? `${unread >= 100 ? 'More than 99' : unread} unread notifications` : ''}</span>
    {open && <InboxPanel key={owner} owner={owner} inbox={inbox} close={() => { setOpen(false); trigger.current?.focus(); }} />}
  </div>;
}

function InboxPanel({ owner, inbox, close }: { owner: string; inbox: Snapshot | null; close: () => void }) {
  const [trail, setTrail] = useState<number[]>([]);
  const before = trail.at(-1) ?? null;
  const [older, setOlder] = useState<InboxPage | null>(null);
  const [olderError, setOlderError] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const [pending, setPending] = useState(false);
  const revision = inbox?.revision;
  useEffect(() => {
    if (before === null) return;
    const abort = new AbortController();
    setOlder(null); setOlderError(false);
    readInbox(owner, AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]), before)
      .then(page => { if (!abort.signal.aborted) setOlder(page); })
      .catch(() => { if (!abort.signal.aborted) setOlderError(true); });
    return () => abort.abort();
  }, [before, owner, revision]);
  const page = before === null ? inbox?.page : older;
  async function mark(ids: number[]) {
    if (!ids.length) return;
    setWriteError(false); setPending(true);
    try {
      const response = await fetch('/api/notifications', {
        method: 'PATCH', keepalive: true,
        headers: { 'Content-Type': 'application/json', [INBOX_VIEWER_HEADER]: owner }, body: JSON.stringify({ ids }),
      });
      if (!response.ok) throw new Error('Write failed.');
      invalidateInbox();
    } catch { setWriteError(true); } finally { setPending(false); }
  }
  return <section className="cadmium-inbox" id="cadmium-inbox" aria-label="Notification inbox">
    <header className="cadmium-inbox-header"><div>
      <h2>Notifications</h2><span className="cadmium-inbox-status"><Radio size={12} aria-hidden="true" /> {inbox?.live ? 'Live' : 'Syncing periodically'}</span>
    </div><button className="icon-button" aria-label="Close notifications" onClick={close}><X size={17} /></button></header>
    {writeError && <p className="form-error" role="alert">Could not mark updates read. Try again.</p>}
    {(before === null ? inbox?.error : olderError) ? <p className="cadmium-inbox-empty">Could not refresh notifications. <button onClick={invalidateInbox}>Retry</button></p>
      : !page ? <p className="cadmium-inbox-empty" role="status">Loading notifications…</p>
      : page.items.length ? <ul className="cadmium-inbox-items">
        {page.items.map(item => <li key={item.id} data-unread={!item.readAt}>
          <Link href={notificationPath(item)} onClick={() => { if (!item.readAt) void mark([item.id]); close(); }}>
            <Box size={16} aria-hidden="true" />
            <span><b>{item.modelTitle}</b><span>{item.kind === 'upload_ready'
              ? item.version === 1 ? 'Your model upload is complete' : `Your revision ${item.version} is ready`
              : item.version === 1 ? `${item.authorName} published a model` : `${item.authorName} published revision ${item.version}`}</span>
              <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
            </span>{!item.readAt && <span className="cadmium-inbox-dot" aria-label="Unread" />}
          </Link>
        </li>)}
      </ul> : <p className="cadmium-inbox-empty">You’re caught up. Upload completions and new public models from makers you follow appear here.</p>}
    <footer className="cadmium-inbox-footer">
      <button disabled={pending || !page?.items.some(item => !item.readAt)} onClick={() => void mark(page?.items.filter(item => !item.readAt).map(item => item.id) ?? [])}><Check size={14} /> Mark page read</button>
      {before !== null && <button onClick={() => { setOlder(null); setTrail(old => old.slice(0, -1)); }}><ChevronLeft size={14} /> Newer</button>}
      {page?.nextBefore != null && <button onClick={() => { setOlder(null); setTrail(old => [...old, page.nextBefore!]); }}>Older <ChevronRight size={14} /></button>}
    </footer>
    {inbox?.page && !inbox.page.followingEnabled && <p className="cadmium-inbox-note">Following alerts are off. <Link href="/dashboard" onClick={close}>Change in your workspace ↗</Link></p>}
  </section>;
}
