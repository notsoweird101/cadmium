'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useJobs } from './job-provider';
import { jobErrorMessage, jobsJson, postJson } from '@/lib/jobs';

export function NotificationInbox() {
  const { inbox, inboxError, inboxLoading, refreshInbox } = useJobs();
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const action = useRef<AbortController | null>(null);
  useEffect(() => () => action.current?.abort(), []);
  async function markRead(id: string) {
    if (action.current) return;
    const controller = new AbortController(); action.current = controller;
    setBusy(id); setError('');
    try {
      await jobsJson(`/api/notifications/${encodeURIComponent(id)}/read`, postJson({}, controller.signal));
      if (!controller.signal.aborted) refreshInbox();
    } catch (error) {
      if (!controller.signal.aborted) setError(jobErrorMessage(error));
    } finally {
      if (!controller.signal.aborted) { action.current = null; setBusy(''); }
    }
  }
  return <section className="notification-inbox" id="notifications" aria-labelledby="inbox-heading">
    <header><h2 id="inbox-heading">In-app notifications</h2><span>{inbox?.unread ?? 0} unread</span></header>
    <p>Latest 50 notifications. Updates appear here when you return; no email or push notifications are sent.</p>
    {inboxError != null && <div className="service-notice" role="status">{jobErrorMessage(inboxError)} <button className="text-button accent-text" disabled={inboxLoading} onClick={refreshInbox}>Refresh inbox</button></div>}
    {!inbox && !inboxError && <p role="status">Loading notifications…</p>}
    {inbox?.notifications.length === 0 && <p>No notifications yet.</p>}
    <ul>{inbox?.notifications.slice(0, 50).map(item => <li key={item.id} className={item.read_at ? '' : 'notification-unread'}>
      <div><Link href={`/jobs/${encodeURIComponent(item.job_id)}`}>{item.message}</Link><time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time></div>
      {!item.read_at && <button className="button small secondary" disabled={Boolean(busy)} onClick={() => markRead(item.id)} aria-label={`Mark notification as read: ${item.message}`}>{busy === item.id ? 'Saving…' : 'Mark read'}</button>}
    </li>)}</ul>
    {error && <p className="form-error" role="alert">{error}</p>}
  </section>;
}
