'use client';
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronDown, Download } from 'lucide-react';
import { useApp } from './providers';
import { useJobs } from './job-provider';
import { jobErrorMessage, prepareJobRequest, submitJob, type JobRequest } from '@/lib/jobs';

type Props = { modelId: string; versionId: string | null; sample: boolean; originalFormat: string; onDirect: (original: boolean) => Promise<void> };
export function JobDownload(props: Props) {
  const { user } = useApp();
  return <DownloadControl key={`${user?.id ?? 'guest'}:${props.modelId}:${props.versionId}`} {...props}/>;
}
function DownloadControl({ modelId, versionId, sample, originalFormat, onDirect }: Props) {
  const { user, notify } = useApp(), { enabled, checking, note } = useJobs(), router = useRouter();
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), action = useRef<AbortController | null>(null);
  const requests = useRef<Partial<Record<'glb' | 'original', JobRequest>>>({});
  const optionsId = useId(), queued = Boolean(user && !sample && enabled);
  useEffect(() => () => action.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  async function download(format: 'glb' | 'original') {
    if (action.current) return;
    if (!queued) {
      setOpen(false);
      if (user && !sample) notify(`${note} Using direct download.`);
      await onDirect(format === 'original'); return;
    }
    const controller = new AbortController(); action.current = controller;
    const request = requests.current[format] ??= prepareJobRequest({ kind: 'download', modelId, versionId, format });
    setBusy(true); setError('');
    try {
      const job = await submitJob(request, controller.signal);
      if (!controller.signal.aborted) { notify('Download preparation requested. Open the job to get the file when it is ready.'); router.push(`/jobs/${encodeURIComponent(job.id)}`); }
    } catch (error) {
      if (!controller.signal.aborted) setError(`${jobErrorMessage(error)} Selecting the same format resends the same request, not a new job.`);
    } finally {
      if (!controller.signal.aborted) { action.current = null; setBusy(false); }
    }
  }
  return <div className="dropdown-wrap job-download" ref={root}>
    <button ref={trigger} className="button small primary" aria-expanded={open} aria-controls={optionsId} onClick={() => setOpen(!open)}>Download <ChevronDown size={14}/></button>
    {open && <div className="dropdown" id={optionsId} role="group" aria-label="Download options">
      <p className="job-download-note">{queued ? 'Queue preparation, then get the file from Jobs. No automatic download.' : user && !sample ? note : 'Direct download — no background job needed.'}</p>
      <button disabled={busy || Boolean(user && !sample && checking)} onClick={() => download('glb')}>Optimized GLB <Download size={14}/></button>
      <button disabled={busy || Boolean(user && !sample && checking)} onClick={() => download('original')}>Original ({originalFormat}) <Download size={14}/></button>
      {busy && <p className="job-download-note" role="status">Requesting preparation…</p>}
      {error && <p className="form-error" role="alert">{error} <Link className="accent-text" href="/jobs">Check jobs →</Link></p>}
    </div>}
  </div>;
}
