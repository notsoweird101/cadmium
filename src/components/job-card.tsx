'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Download } from 'lucide-react';
import { useApp } from './providers';
import { jobErrorMessage, jobFinished, jobsJson, jobStage, openJobDownload, postJson, type Job } from '@/lib/jobs';

export function JobCard({ job, onChange, detail = false }: { job: Job; onChange: () => void; detail?: boolean }) {
  const { notify } = useApp();
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const action = useRef<AbortController | null>(null);
  useEffect(() => () => action.current?.abort(), []);
  const stage = jobStage(job), modelId = job.model_id ?? job.result?.modelId;
  async function act(kind: 'cancel' | 'download') {
    if (action.current) return;
    const controller = new AbortController(); action.current = controller;
    setBusy(kind); setError('');
    try {
      if (kind === 'cancel') {
        await jobsJson<{ job: Job }>(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, postJson({}, controller.signal));
        if (!controller.signal.aborted) { notify('Cancellation request acknowledged. Checking the confirmed job state.'); onChange(); }
      } else {
        const result = await jobsJson<{ url: string; filename: string }>(`/api/jobs/${encodeURIComponent(job.id)}/download`, { signal: controller.signal });
        if (!controller.signal.aborted) { openJobDownload(result.url, result.filename); notify('Download link opened. Your browser controls whether the file is saved.'); }
      }
    } catch (error) {
      if (!controller.signal.aborted) setError(jobErrorMessage(error));
    } finally {
      if (!controller.signal.aborted) { action.current = null; setBusy(''); }
    }
  }
  const steps = job.kind === 'model' ? ['queued', 'validating', 'converting', 'thumbnail', 'packaging', 'publishing', 'ready'] : ['queued', 'packaging', 'publishing', 'ready'];
  return <article className="job-card" aria-label={`${job.kind === 'model' ? 'Model processing' : 'Download'} job ${job.id}`}>
    <header><div><span className="eyebrow">{job.kind === 'model' ? 'MODEL PROCESSING' : 'DOWNLOAD PREPARATION'}</span><h2>{detail ? `Job ${job.id.slice(0, 8)}` : <Link href={`/jobs/${encodeURIComponent(job.id)}`}>Job {job.id.slice(0, 8)} <ArrowUpRight size={15}/></Link>}</h2></div><span className={`job-stage stage-${stage}`} role="status">{stage}</span></header>
    <p className="job-meta">Created {new Date(job.created_at).toLocaleString()} · Attempt {job.attempts} of {job.max_attempts}</p>
    {detail && <ol className="job-stages" aria-label="Processing stages, not percentage progress">{steps.map(step => <li key={step} aria-current={step === stage ? 'step' : undefined}>{step}</li>)}</ol>}
    {!jobFinished(job) && <p>{stage === 'retrying' ? 'The worker is retrying within its existing attempt limit.' : 'Processing continues on the server. You can leave this page.'} Updates pause while this tab is hidden.</p>}
    {job.status === 'succeeded' && <p>{job.kind === 'model' ? 'Your model is ready to view.' : 'Your download is ready. Nothing has been saved to your device yet.'}</p>}
    {job.status === 'failed' && <p>Processing failed. Attempts have not been reset.{job.error_code && /^[a-z0-9_-]{1,80}$/i.test(job.error_code) ? ` Reference: ${job.error_code}.` : ''}</p>}
    {job.status === 'cancelled' && <p>This job was cancelled.</p>}
    {job.status === 'expired' && <p>This result has expired and is no longer available.</p>}
    {job.expires_at && <p className="job-meta">Result expiry: {new Date(job.expires_at).toLocaleString()}. Access is checked again when you request the file.</p>}
    <div className="job-actions">
      {!jobFinished(job) && <button className="button small secondary" disabled={Boolean(busy)} onClick={() => act('cancel')}>{busy === 'cancel' ? 'Requesting cancellation…' : 'Cancel job'}</button>}
      {job.status === 'succeeded' && job.kind === 'download' && <button className="button small primary" disabled={Boolean(busy)} onClick={() => act('download')}>{busy === 'download' ? 'Checking access…' : 'Get download'} <Download size={15}/></button>}
      {job.status === 'succeeded' && job.kind === 'model' && modelId && <Link className="button small primary" href={`/model/${encodeURIComponent(modelId)}`}>Open model <ArrowUpRight size={15}/></Link>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
  </article>;
}
