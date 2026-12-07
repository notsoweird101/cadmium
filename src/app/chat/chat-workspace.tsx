'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowUp, Hash, MessageSquare, Send, UsersRound } from 'lucide-react';
import { PlatformHeader } from '@/components/platform-header';
import { useApp } from '@/components/providers';
import { useLiveInbox } from '@/components/live-inbox';
import { backendConfigured } from '@/lib/supabase';
import { CHAT_UTF8_LIMIT, CHAT_VISIBLE_LIMIT, inspectChatText } from '@/lib/chat';
import type { ChatRoom, ChatRooms, ChatSend } from '@/lib/chat';
import { chatErrorMessage, chatRequest, isChatAccessError } from './chat-client';
import { useChatHistory } from './use-chat-history';
import styles from './chat.module.css';

const stampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const connectionLabel = {
  connecting: 'Connecting…',
  live: 'Live updates',
  polling: 'Polling for messages · reconnecting',
  offline: 'Offline · waiting to reconnect',
};

export function ChatWorkspace() {
  const { user, authReady } = useApp();
  return <>
    <PlatformHeader />
    <main className={styles.page} aria-labelledby="chat-title">
      <header className={styles.heading}>
        <p className="eyebrow"><MessageSquare aria-hidden="true" size={15} /> CADmium community</p>
        <h1 id="chat-title">Chat</h1>
        <p>Talk with the CADmium community or choose a room for your team.</p>
      </header>
      {!backendConfigured ? <p className={styles.notice} role="status">Chat is unavailable on this server.</p>
        : !authReady ? <p className={styles.notice} role="status">Checking your session…</p>
        : !user ? <section className={styles.notice} aria-labelledby="chat-sign-in">
          <h2 id="chat-sign-in">Join the conversation</h2>
          <p>Sign in to browse rooms and send messages.</p>
          <Link className="button primary" href="/sign-in?next=/chat">Sign in to chat</Link>
        </section>
        : <SignedInChat key={user.id} viewerId={user.id} />}
    </main>
  </>;
}

function SignedInChat({ viewerId }: { viewerId: string }) {
  const [rooms, setRooms] = useState<ChatRoom[] | null>(null);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState('');
  const reload = useRef<() => void>(() => {});
  const membershipChange = useLiveInbox()?.liveChange;

  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let reading = false, again = false;
    async function refresh() {
      if (signal.aborted) return;
      if (reading) { again = true; return; }
      reading = true;
      try {
        const data = await chatRequest<ChatRooms>('/api/chat', viewerId, signal);
        if (signal.aborted) return;
        setRooms(data.rooms);
        setError('');
      } catch (error) {
        if (signal.aborted) return;
        if (isChatAccessError(error)) setRooms(null);
        setError(chatErrorMessage(error));
      } finally {
        reading = false;
        if (again) { again = false; void refresh(); }
      }
    }
    function refreshVisible() {
      if (document.visibilityState === 'visible' && navigator.onLine) void refresh();
    }
    reload.current = () => { void refresh(); };
    void refresh();
    const interval = window.setInterval(refreshVisible, 30_000);
    window.addEventListener('focus', refreshVisible);
    window.addEventListener('online', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      lifetime.abort();
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshVisible);
      window.removeEventListener('online', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [viewerId]);
  useEffect(() => { if (membershipChange) reload.current(); }, [membershipChange]);

  const active = rooms?.find(room => room.id === selected) ?? rooms?.[0];
  return <>
    {error && <div className={styles.error}><p role="alert">{error}</p><button className={styles.control} type="button" onClick={() => reload.current()}>Retry rooms</button></div>}
    {!rooms && !error && <p className={styles.notice} role="status">Opening rooms…</p>}
    {rooms?.length === 0 && <p className={styles.notice} role="status">No rooms are available for this account.</p>}
    {rooms && active && <div className={styles.workspace}>
      <nav className={styles.rooms} aria-label="Chat rooms">
        <h2>Rooms</h2>
        <ul className={styles.roomList}>{rooms.map(room => {
          const Icon = room.kind === 'general' ? Hash : UsersRound;
          return <li key={room.id}>
            <button type="button" aria-current={room.id === active.id ? 'true' : undefined} onClick={() => setSelected(room.id)}>
              <Icon size={17} aria-hidden="true" /> <span dir="auto">{room.name}</span>
            </button>
          </li>;
        })}</ul>
        <div className={styles.roomPicker}>
          <label htmlFor="chat-room-picker">Room</label>
          <select id="chat-room-picker" value={active.id} onChange={event => setSelected(event.target.value)}>
            {rooms.map(room => <option value={room.id} key={room.id}>{room.name}</option>)}
          </select>
        </div>
      </nav>
      <Room key={active.id} room={active} viewerId={viewerId} />
    </div>}
  </>;
}

function Room({ room, viewerId }: { room: ChatRoom; viewerId: string }) {
  const { history, loading, loadingOlder, error, connection, controls } = useChatHistory(room.id, viewerId);
  const [draft, setDraft] = useState('');
  const [working, setWorking] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ action: 'send' | 'remove'; text: string } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [announcement, setAnnouncement] = useState<{ seq: number; text: string } | null>(null);
  const newestSeen = useRef<number | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const olderAnchor = useRef<{ id: string; top: number } | null>(null);
  const pending = useRef<ChatSend | null>(null);
  const mutating = useRef(false);
  const text = inspectChatText(draft);
  const url = `/api/chat/${room.id}`;

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    if (olderAnchor.current && !loadingOlder) {
      const { id, top } = olderAnchor.current;
      const anchor = document.getElementById(id);
      if (anchor) view.scrollTop += anchor.getBoundingClientRect().top - top;
      olderAnchor.current = null;
    } else if (pinned.current && !loadingOlder) {
      view.scrollTop = view.scrollHeight;
    }
  }, [history, loadingOlder]);

  useEffect(() => {
    if (!history) { newestSeen.current = null; setAnnouncement(null); return; }
    const newest = history.messages[0];
    const prev = newestSeen.current;
    newestSeen.current = Math.max(prev ?? 0, newest?.seq ?? 0);
    if (prev === null || !newest || newest.seq <= prev) return;
    const added = history.messages.filter(message => message.seq > prev).length;
    setAnnouncement({ seq: newest.seq, text: added > 1 ? `${added} new messages.`
      : newest.authorId === viewerId ? 'Your message was received.' : `New message from ${newest.authorName}.` });
  }, [history, viewerId]);

  function loadOlder() {
    const first = history?.messages.at(-1);
    const anchor = first && document.getElementById(`chat-message-${first.id}`);
    if (anchor) olderAnchor.current = { id: anchor.id, top: anchor.getBoundingClientRect().top };
    controls.current?.loadOlder();
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const scope = controls.current;
    if (!scope || scope.signal.aborted || mutating.current || text.issue || !history || connection === 'offline') return;
    mutating.current = true;
    setWorking('send');
    setActionError(null);
    try {
      // Keep the same idempotency ID when the same draft is retried without an acknowledgement.
      const outgoing = pending.current?.body === text.body ? pending.current : { id: crypto.randomUUID(), body: text.body };
      pending.current = outgoing;
      const ack = await chatRequest<{ id: string }>(url, viewerId, scope.signal, { method: 'POST', body: outgoing });
      if (scope.signal.aborted) return;
      if (ack.id !== outgoing.id) throw new Error('No acknowledgement');
      pending.current = null;
      setDraft('');
      pinned.current = true;
      setAtBottom(true);
    } catch (error) {
      if (!scope.signal.aborted) setActionError({ action: 'send', text: chatErrorMessage(error) });
    } finally {
      mutating.current = false;
      if (!scope.signal.aborted) { setWorking(null); scope.refresh(); }
    }
  }

  async function remove(id: string) {
    const scope = controls.current;
    if (!scope || scope.signal.aborted || mutating.current || !window.confirm('Remove this message?')) return;
    mutating.current = true;
    setWorking(id);
    setActionError(null);
    try {
      const ack = await chatRequest<{ ok: boolean }>(url, viewerId, scope.signal, { method: 'DELETE', body: { id } });
      if (scope.signal.aborted) return;
      if (!ack.ok) throw new Error('No acknowledgement');
      viewport.current?.focus({ preventScroll: true });
    } catch (error) {
      if (!scope.signal.aborted) setActionError({ action: 'remove', text: chatErrorMessage(error) });
    } finally {
      mutating.current = false;
      if (!scope.signal.aborted) { setWorking(null); scope.refresh(); }
    }
  }

  const orderedMessages = history?.messages.slice().reverse() ?? [];
  return <section className={styles.conversation} aria-labelledby="chat-room-title">
    <header className={styles.roomHeader}>
      <div>
        <p className="eyebrow">{room.kind === 'general' ? 'General room' : 'Team room'}</p>
        <h2 id="chat-room-title" dir="auto">{room.name}</h2>
      </div>
      <p className={styles.connection} data-connection={connection} role="status">{connectionLabel[connection]}</p>
    </header>
    <p className="sr-only" role="status">{announcement && <span key={announcement.seq}>{announcement.text}</span>}</p>
    {error && <div className={styles.error}><p role="alert">{error}</p><button className={styles.control} type="button" onClick={() => controls.current?.refresh()}>Retry history</button></div>}
    <div className={styles.viewport} tabIndex={0} role="region" aria-label={`Messages in ${room.name}`} aria-busy={loading || loadingOlder} ref={viewport}
      onScroll={event => {
        const view = event.currentTarget;
        pinned.current = view.scrollHeight - view.scrollTop - view.clientHeight < 56;
        setAtBottom(pinned.current);
      }}>
      {history?.nextBefore != null && <div className={styles.older}>
        <button className={styles.control} type="button" onClick={loadOlder} disabled={loadingOlder || connection === 'offline'}>
          <ArrowUp size={15} aria-hidden="true" /> {loadingOlder ? 'Loading older messages…' : 'Load older messages'}
        </button>
      </div>}
      {loading && <p className={styles.empty} role="status">Loading messages…</p>}
      {history && orderedMessages.length === 0 && <p className={styles.empty}>No messages yet. Start the conversation.</p>}
      {orderedMessages.length > 0 && <ol className={styles.messages}>
        {orderedMessages.map(message => {
          const mine = message.authorId === viewerId;
          const author = mine ? 'You' : message.authorName;
          const date = new Date(message.createdAt);
          return <li id={`chat-message-${message.id}`} className={styles.message} key={message.id}>
            <div className={styles.messageHead}>
              <bdi className={mine ? styles.mine : undefined}>{author}</bdi>
              <time dateTime={message.createdAt}>{Number.isNaN(+date) ? '' : stampFormat.format(date)}</time>
              {!message.deleted && (mine || room.canModerate) && <button className={styles.remove} type="button"
                aria-label={`Remove message from ${author}`} disabled={working !== null || connection === 'offline'} onClick={() => void remove(message.id)}>
                {working === message.id ? 'Removing…' : 'Remove'}
              </button>}
            </div>
            <p dir="auto" className={message.deleted ? styles.deleted : styles.body}>{message.deleted ? 'Message removed' : message.body}</p>
          </li>;
        })}
      </ol>}
    </div>
    {!atBottom && history && <div className={styles.latest}><button className={styles.control} type="button" onClick={() => {
      const view = viewport.current;
      if (view) { view.scrollTop = view.scrollHeight; view.focus({ preventScroll: true }); }
    }}><ArrowDown size={15} aria-hidden="true" /> Jump to latest</button></div>}
    <form className={styles.composer} onSubmit={send}>
      <label htmlFor="chat-message-input">Message</label>
      <textarea id="chat-message-input" rows={2} maxLength={CHAT_UTF8_LIMIT} value={draft} readOnly={working === 'send'} disabled={history === null}
        placeholder="Write a message…" aria-describedby="chat-message-count" aria-invalid={text.issue === 'limit' || text.issue === 'invalid' || undefined}
        onChange={event => { setDraft(event.target.value); if (actionError?.action === 'send') setActionError(null); }} />
      {actionError && <p className={styles.actionError} role="alert">{actionError.text}</p>}
      <div className={styles.formFooter}>
        <p id="chat-message-count">{text.issue === 'limit' ? 'Message exceeds the character or text size limit.'
          : text.issue === 'invalid' ? 'Message contains unsupported characters.'
          : `${text.count} / ${CHAT_VISIBLE_LIMIT} characters`}</p>
        <button className="button primary" type="submit" disabled={!!text.issue || history === null || working !== null || connection === 'offline'}>
          <Send size={16} aria-hidden="true" />{working === 'send' ? 'Sending…' : actionError?.action === 'send' ? 'Retry send' : 'Send'}
        </button>
      </div>
    </form>
  </section>;
}
