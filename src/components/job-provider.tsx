'use client';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Bell } from 'lucide-react';
import { useApp } from './providers';
import { jobsJson, pollDelay, transientJobError, type Capabilities, type JobNotification } from '@/lib/jobs';

type Resource<T> = { key: string; data?: T; error?: unknown; loading: boolean };
export function useJobResource<T>(path: `/api/${string}`, enabled: boolean, interval = 6000, stopWhen?: (data: T) => boolean) {
  const { user } = useApp();
  const key = `${user?.id ?? 'guest'}:${path}`;
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<Resource<T>>({ key: '', loading: false });
  const stop = useRef(stopWhen); stop.current = stopWhen;
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!enabled || !user) return;
    let disposed = false, stopped = false, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined, active: AbortController | undefined;
    setState(previous => ({ key, data: previous.key === key ? previous.data : undefined, loading: true }));
    async function poll() {
      if (disposed || stopped || document.hidden) return;
      const controller = new AbortController(); active = controller;
      setState(previous => ({ ...previous, loading: true }));
      try {
        const data = await jobsJson<T>(path, { signal: controller.signal });
        if (disposed || controller.signal.aborted) return;
        failures = 0; stopped = Boolean(stop.current?.(data));
        setState({ key, data, loading: false });
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        failures++;
        stopped = !transientJobError(error) || pollDelay(failures, interval) === null;
        setState(previous => ({ key, data: transientJobError(error) ? previous.data : undefined, error, loading: false }));
      } finally {
        if (!disposed && !controller.signal.aborted && !stopped) timer = setTimeout(poll, pollDelay(failures, interval)!);
      }
    }
    function visibility() {
      clearTimeout(timer); active?.abort();
      if (!document.hidden) void poll();
    }
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => { disposed = true; clearTimeout(timer); active?.abort(); document.removeEventListener('visibilitychange', visibility); };
  }, [key, enabled, revision, interval, path, user?.id]);
  return { data: enabled && state.key === key ? state.data : undefined, error: enabled && state.key === key ? state.error : undefined, loading: enabled && (state.key !== key || state.loading), refresh };
}

type Inbox = { notifications: JobNotification[]; unread: number };
const JobsContext = createContext({
  capability: undefined as Capabilities | undefined, checking: false, enabled: false,
  note: 'Background jobs are not enabled. Existing local preparation and direct downloads remain available.',
  inbox: undefined as Inbox | undefined, inboxError: undefined as unknown, inboxLoading: false,
  refreshInbox: () => {}, refreshCapability: () => {},
});
export function JobProvider({ children }: { children: React.ReactNode }) {
  const { user } = useApp();
  const capabilities = useJobResource<Capabilities>('/api/jobs/capabilities', Boolean(user), 6000, () => true);
  const raw = capabilities.data;
  const capability = raw && typeof raw.enabled === 'boolean' && Array.isArray(raw.serverFormats) ? raw : undefined;
  const enabled = capability?.enabled === true;
  const inbox = useJobResource<Inbox>('/api/notifications', Boolean(user && enabled), 15000);
  const note = capabilities.loading && !capability ? 'Checking background processing availability…' : !capability
    ? 'Background jobs are unavailable right now. Existing local preparation and direct downloads remain available.'
    : 'Background jobs are not enabled. Existing local preparation and direct downloads remain available.';
  return <JobsContext.Provider value={{ capability, checking: capabilities.loading && !capability, enabled, note, inbox: inbox.data, inboxError: inbox.error, inboxLoading: inbox.loading, refreshInbox: inbox.refresh, refreshCapability: capabilities.refresh }}>{children}</JobsContext.Provider>;
}
export const useJobs = () => useContext(JobsContext);
export function JobNavigation() {
  const { user } = useApp();
  const { inbox } = useJobs();
  if (!user) return null;
  const unread = Math.max(0, inbox?.unread ?? 0);
  return <Link className="icon-button jobs-nav" href="/jobs" aria-label={`Jobs and notifications${unread ? `, ${unread} unread` : ''}`} title="Jobs and notifications"><Bell size={18}/>{unread > 0 && <span className="jobs-badge" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}</Link>;
}
