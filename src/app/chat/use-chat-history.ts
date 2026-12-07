'use client';

import { useEffect, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import type { ChatHistory } from '@/lib/chat';
import { chatErrorMessage, chatRequest, isChatAccessError, refreshChatRange } from './chat-client';

type Connection = 'connecting' | 'live' | 'polling' | 'offline';
type Controls = { signal: AbortSignal; refresh: () => void; loadOlder: () => void };
const DEBOUNCE_MS = 160;
const POLL_MS = 6000;
const RECONCILE_MS = 30000;
const REJOIN_AFTER_MS = 18000;
// Supabase reuses a channel with an existing topic. Wait for leave if a user rapidly reopens a room.
const leaving = new Map<string, Promise<unknown>>();

export function useChatHistory(roomId: string, viewerId: string) {
  const [history, setHistory] = useState<ChatHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState('');
  const [connection, setConnection] = useState<Connection>('connecting');
  const controls = useRef<Controls | null>(null);

  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const client = supabase();
    let snapshot: ChatHistory | null = null;
    let busy = false, dirty = false, olderQueued = false;
    let refreshTimer: number | undefined;
    let channel: RealtimeChannel | null = null;
    let joining = false, subscribed = false, accessBlocked = false;
    let rejoinAt = 0;
    let refreshedAt = 0;
    const url = `/api/chat/${roomId}`;

    function readPage(before: number | null) {
      return chatRequest<ChatHistory>(before === null ? url : `${url}?before=${before}`, viewerId, signal);
    }

    function schedule() {
      if (signal.aborted || busy) return;
      if (olderQueued) {
        olderQueued = false;
        if (snapshot?.nextBefore != null) { void read('older'); return; }
        setLoadingOlder(false);
      }
      if (dirty && refreshTimer === undefined) {
        refreshTimer = window.setTimeout(() => {
          refreshTimer = undefined;
          if (!busy && dirty) void read('refresh');
        }, DEBOUNCE_MS);
      }
    }

    function invalidate() {
      if (signal.aborted) return;
      // Do not clear invalidations received during a read; run again after it settles.
      dirty = true;
      schedule();
    }

    async function read(mode: 'older' | 'refresh') {
      busy = true;
      if (mode === 'refresh') dirty = false;
      try {
        const previous = snapshot;
        let updated: ChatHistory;
        if (mode === 'older' && previous?.nextBefore != null) {
          const page = await readPage(previous.nextBefore);
          updated = { messages: [...previous.messages, ...page.messages], nextBefore: page.nextBefore };
        } else {
          updated = await refreshChatRange(readPage, previous?.messages.at(-1)?.seq);
        }
        if (signal.aborted) return;
        snapshot = updated;
        setHistory(updated);
        setError('');
        if (mode === 'refresh') refreshedAt = Date.now();
        if (accessBlocked) {
          accessBlocked = false;
          void join();
        }
      } catch (error) {
        if (signal.aborted) return;
        refreshedAt = 0;
        if (isChatAccessError(error)) {
          accessBlocked = true;
          leave();
          setConnection(navigator.onLine ? 'polling' : 'offline');
          snapshot = null;
          setHistory(null);
        }
        setError(chatErrorMessage(error));
      } finally {
        busy = false;
        if (!signal.aborted) {
          setLoading(false);
          if (mode === 'older') setLoadingOlder(false);
          schedule();
        }
      }
    }

    function leave() {
      const current = channel;
      channel = null;
      subscribed = false;
      if (!client || !current) return;
      const task = client.removeChannel(current).catch(() => {});
      leaving.set(roomId, task);
      void task.then(() => { if (leaving.get(roomId) === task) leaving.delete(roomId); });
    }

    async function join() {
      if (!client || signal.aborted || accessBlocked || !navigator.onLine || joining || channel) return;
      joining = true;
      try {
        await leaving.get(roomId);
        if (signal.aborted || accessBlocked || !navigator.onLine) return;
        rejoinAt = Date.now() + REJOIN_AFTER_MS;
        const current = client.channel(`cadmium:room:${roomId}`, { config: { private: true } });
        channel = current;
        current.on('broadcast', { event: 'changed' }, () => {
          if (channel === current) invalidate();
        }).subscribe(status => {
          if (signal.aborted || channel !== current) return;
          if (status === 'SUBSCRIBED') {
            subscribed = true;
            setConnection('live');
          } else {
            if (subscribed) rejoinAt = Date.now() + REJOIN_AFTER_MS;
            subscribed = false;
            setConnection(navigator.onLine ? 'polling' : 'offline');
            if (status === 'CLOSED') leave();
          }
          invalidate();
        });
      } catch {
        if (signal.aborted) return;
        leave();
        setConnection(navigator.onLine ? 'polling' : 'offline');
      } finally {
        joining = false;
      }
    }

    function offline() {
      leave();
      setConnection('offline');
    }

    function checkVisible() {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      invalidate();
      void join();
    }

    function online() {
      setConnection(subscribed ? 'live' : 'connecting');
      checkVisible();
    }

    controls.current = {
      signal, refresh: invalidate,
      loadOlder() {
        if (signal.aborted || olderQueued || snapshot?.nextBefore == null) return;
        olderQueued = true;
        setLoadingOlder(true);
        schedule();
      },
    };
    if (!navigator.onLine) offline();
    else {
      setConnection(client ? 'connecting' : 'polling');
      void join();
    }
    void read('refresh');
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      if (subscribed && client?.realtime.isConnected()) {
        // Retry failed reads and reconcile even if a broadcast was lost without a close event.
        if (!busy && Date.now() - refreshedAt >= RECONCILE_MS) invalidate();
        return;
      }
      if (subscribed) { subscribed = false; rejoinAt = Date.now() + REJOIN_AFTER_MS; }
      setConnection('polling');
      if (channel && Date.now() >= rejoinAt) leave();
      invalidate();
      void join();
    }, POLL_MS);
    window.addEventListener('focus', checkVisible);
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', checkVisible);
    return () => {
      lifetime.abort();
      controls.current = null;
      window.clearInterval(poll);
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      window.removeEventListener('focus', checkVisible);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', checkVisible);
      leave();
    };
  }, [roomId, viewerId]);

  return { history, loading, loadingOlder, error, connection, controls };
}
