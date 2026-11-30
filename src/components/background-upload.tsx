'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { Upload } from 'tus-js-client';
import { validateSources, type SourceInput } from '@/lib/assembly-input';
import { jobErrorMessage, jobsJson, postJson, prepareJobRequest, runSignedUpload, signedUploadOptions, submitJob, uploadPercent, type JobRequest, type ModelDetails, type Reservation } from '@/lib/jobs';

type SourceFile = SourceInput & { file: File };
type Props = {
  items: SourceFile[]; defaultTitle: string; defaultVisibility: string; revisionOf: string; defaultRevisionLabel: string;
  onLock: (locked: boolean) => void; onLocal: () => void;
};
type Transfer = { reservation: Reservation; request: JobRequest; files: SourceFile[]; uploads: Upload[]; completed: number; sent: number[]; submitted: boolean };
export function BackgroundUpload({ items, defaultTitle, defaultVisibility, revisionOf, defaultRevisionLabel, onLock, onLocal }: Props) {
  const router = useRouter();
  const [title, setTitle] = useState(defaultTitle), [visibility, setVisibility] = useState(defaultVisibility);
  const [revisionLabel, setRevisionLabel] = useState(defaultRevisionLabel), [revisionNotes, setRevisionNotes] = useState('');
  const [phase, setPhase] = useState('idle'), [running, setRunning] = useState(false), [locked, setLocked] = useState(false);
  const [sent, setSent] = useState(0), [error, setError] = useState(''), [jobId, setJobId] = useState('');
  const transfer = useRef<Transfer | null>(null), operation = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => { if (!transfer.current) { setTitle(defaultTitle); setVisibility(defaultVisibility); setRevisionLabel(defaultRevisionLabel); } }, [defaultTitle, defaultVisibility, defaultRevisionLabel]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; operation.current?.abort(); transfer.current = null; onLock(false); }; }, [onLock]);
  useEffect(() => {
    if (!locked) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [locked]);
  const total = items.reduce((bytes, item) => bytes + item.size, 0);
  async function start(event: React.FormEvent) {
    event.preventDefault();
    if (operation.current || jobId) return;
    const controller = new AbortController(); operation.current = controller;
    setRunning(true); setLocked(true); onLock(true); setError('');
    try {
      if (!transfer.current) {
        setPhase('reserving');
        const files = validateSources(items);
        const reservation = await jobsJson<Reservation>('/api/uploads', postJson({ action: 'reserve', processing: 'server', files, revisionOf: revisionOf || undefined, revisionLabel, revisionNotes }, controller.signal));
        controller.signal.throwIfAborted();
        if (!reservation.id || Object.keys(reservation.uploads).length !== files.length || files.some((_, i) => !reservation.uploads[`source_${i}`]?.token || !reservation.uploads[`source_${i}`]?.path)) throw new Error('Incomplete source authorization.');
        const details: ModelDetails = { title, visibility: visibility as ModelDetails['visibility'] };
        transfer.current = { reservation, request: prepareJobRequest({ kind: 'model', reservationId: reservation.id, details }), files: items.slice(), uploads: [], completed: 0, sent: items.map(() => 0), submitted: false };
      }
      const current = transfer.current;
      if (current.completed < current.files.length) {
        setPhase('uploading');
        const { Upload } = await import('tus-js-client');
        controller.signal.throwIfAborted();
        for (let i = current.completed; i < current.files.length; i++) {
          const item = current.files[i];
          current.uploads[i] ??= new Upload(item.file, signedUploadOptions(current.reservation.uploads[`source_${i}`], process.env.NEXT_PUBLIC_SUPABASE_URL!));
          await runSignedUpload(current.uploads[i], controller.signal, bytes => { current.sent[i] = bytes; setSent(current.sent.reduce((sum, value) => sum + value, 0)); });
          controller.signal.throwIfAborted();
          current.sent[i] = item.size; current.completed = i + 1;
          setSent(current.sent.reduce((sum, value) => sum + value, 0));
        }
      }
      controller.signal.throwIfAborted();
      setPhase('submitting'); current.submitted = true;
      const job = await submitJob(current.request, controller.signal);
      controller.signal.throwIfAborted();
      setJobId(job.id); setPhase('acknowledged'); setLocked(false); onLock(false);
      router.push(`/jobs/${encodeURIComponent(job.id)}`);
    } catch (error) {
      if (!alive.current) return;
      if (controller.signal.aborted && !transfer.current?.submitted) { setPhase('paused'); setError('Transfer cancelled. No processing request was sent. Resume in this tab or discard this unqueued transfer.'); }
      else { setPhase(transfer.current?.submitted ? 'uncertain' : transfer.current ? 'paused' : 'idle'); setError(transfer.current && !transfer.current.submitted ? 'Storage has not confirmed every original. Resume in this tab to retry. If signed authorization expired, discard this unqueued transfer and start again.' : jobErrorMessage(error)); }
      if (!transfer.current) { setLocked(false); onLock(false); }
    } finally {
      if (alive.current && operation.current === controller) { operation.current = null; setRunning(false); }
    }
  }
  function discard() {
    if (operation.current || transfer.current?.submitted) return;
    transfer.current = null; setPhase('idle'); setSent(0); setError(''); setLocked(false); onLock(false);
  }
  return <section className="background-upload" aria-labelledby="background-heading">
    <h2 id="background-heading">Process STEP files in the background.</h2>
    <p>Keep this page open until storage confirms every original and the server acknowledges your job. Processing then continues without this page.</p>
    <p>Transfers can resume only in this open tab. Reloading, leaving this page, or closing the tab loses transfer resume. Check Jobs before starting again. Notifications are in-app only.</p>
    <form className="upload-form" onSubmit={start}>
      <fieldset disabled={locked}>
        <label>Model title<input value={title} required maxLength={140} onChange={event => setTitle(event.target.value)}/></label>
        <label>Who can see it?<select value={visibility} disabled={Boolean(revisionOf)} onChange={event => setVisibility(event.target.value)}><option value="private">Private — only you</option><option value="unlisted">Unlisted — anyone with the link</option><option value="public">Public — share with everyone</option></select></label>
        {revisionOf && <><p>The existing model link and visibility are retained for this revision.</p><label>Revision name<input value={revisionLabel} required maxLength={80} onChange={event => setRevisionLabel(event.target.value)}/></label><label>What changed?<textarea value={revisionNotes} maxLength={2000} onChange={event => setRevisionNotes(event.target.value)}/></label></>}
      </fieldset>
      {phase !== 'idle' && <div className="job-transfer" role="status">
        <strong>{phase === 'reserving' ? 'Reserving original file storage…' : phase === 'uploading' ? 'Transferring originals from this browser…' : phase === 'paused' ? 'Transfer paused' : phase === 'submitting' ? 'Originals stored. Waiting for job acknowledgment…' : phase === 'uncertain' ? 'Originals stored. Job acknowledgment not received.' : 'Job acknowledged. You can leave this page.'}</strong>
        <label>Original file transfer only<progress aria-label="Original file transfer" value={sent} max={total}/></label>
        <output>{sent.toLocaleString()} / {total.toLocaleString()} bytes sent · {uploadPercent(sent, total)}%</output>
        <small>Byte transfer is not conversion progress. At 100%, storage and job acknowledgment may still be pending.</small>
      </div>}
      {!jobId && <div className="job-actions">
        <button className="button primary" disabled={running}>{running ? 'Working…' : phase === 'uncertain' ? 'Retry same job request' : phase === 'paused' ? 'Resume transfer in this tab' : 'Upload originals & start job'}</button>
        {phase === 'uploading' && <button type="button" className="button secondary" onClick={() => { if (!transfer.current?.submitted) operation.current?.abort(new DOMException('Cancelled', 'AbortError')); }}>Cancel transfer</button>}
        {!running && transfer.current && !transfer.current.submitted && <button type="button" className="button secondary" onClick={discard}>Discard unqueued transfer</button>}
        {!locked && <button type="button" className="text-button" onClick={onLocal}>Use local preparation instead</button>}
      </div>}
      {error && <p className="form-error" role="alert">{error}{phase === 'uncertain' && ' Retry uses the same request key and details; it does not reset worker attempts.'}</p>}
      <Link className="text-button accent-text" href={jobId ? `/jobs/${encodeURIComponent(jobId)}` : '/jobs'}>{jobId ? 'Open acknowledged job →' : 'View jobs & notifications →'}</Link>
    </form>
  </section>;
}
