import type { Upload, UploadOptions } from 'tus-js-client';
import type { SourceInput } from './assembly-input';

export type JobStatus = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
export type Job = {
  id: string; kind: 'model' | 'download'; status: JobStatus; stage: string;
  attempts: number; max_attempts: number; model_id: string | null; version_id: string | null;
  reservation_id: string | null; created_at: string; updated_at: string;
  completed_at: string | null; expires_at: string | null; error_code: string | null;
  result?: { modelId?: string; versionId?: string };
};
export type JobNotification = {
  id: string; job_id: string; kind: Job['kind']; message: string;
  read_at: string | null; created_at: string;
};
export type Capabilities = { enabled: boolean; serverFormats: string[]; resumableUploads: boolean };
export type ModelDetails = { title: string; visibility: 'private' | 'unlisted' | 'public'; description?: string; tags?: string[] };
export type JobInput =
  | { kind: 'model'; reservationId: string; details: ModelDetails }
  | { kind: 'download'; modelId: string; versionId: string | null; format: 'glb' | 'original' };
export type JobRequest = Readonly<{ requestKey: string; body: string }>;
export type SignedSource = { path: string; token: string };
export type Reservation = { id: string; uploads: Record<string, SignedSource>; sources: SourceInput[] };

const stages = ['queued', 'validating', 'converting', 'thumbnail', 'packaging', 'publishing', 'ready', 'retrying', 'failed', 'cancelled', 'expired'] as const;
export function jobStage(job: Pick<Job, 'status' | 'stage'>): typeof stages[number] {
  if (job.status === 'succeeded') return 'ready';
  if (job.status !== 'running') return job.status;
  return stages.includes(job.stage as typeof stages[number]) && !['ready', 'failed', 'cancelled', 'expired', 'retrying'].includes(job.stage)
    ? job.stage as typeof stages[number] : 'queued';
}
export function jobFinished(job: Pick<Job, 'status'>) {
  return ['succeeded', 'failed', 'cancelled', 'expired'].includes(job.status);
}
export function supportsBackground(sources: Pick<SourceInput, 'name'>[], capability?: Capabilities) {
  return Boolean(capability?.enabled && capability.resumableUploads && sources.length && sources.every(source => {
    const extension = source.name.split('.').pop()?.toUpperCase();
    return (extension === 'STEP' || extension === 'STP') && capability.serverFormats.includes(extension);
  }));
}
export function uploadPercent(sent: number, total: number) {
  return total > 0 ? Math.floor(Math.min(total, Math.max(0, sent)) / total * 10000) / 100 : 0;
}
export class JobsApiError extends Error {
  constructor(public status: number) { super(`Job service request returned ${status}.`); }
}
export function transientJobError(error: unknown) {
  return !(error instanceof JobsApiError) || [408, 425, 429].includes(error.status) || error.status >= 500;
}
export function jobErrorMessage(error: unknown) {
  if (error instanceof JobsApiError) {
    if (error.status === 401) return 'Your session needs attention. Sign in again, then check your jobs.';
    if ([403, 404].includes(error.status)) return 'This item is unavailable or you no longer have access.';
    if (error.status === 410) return 'This result has expired. It is no longer available to download.';
    if (error.status === 409) return 'The request conflicts with the current server state. Check your jobs before starting another request.';
    if (!transientJobError(error)) return 'The server could not accept this request. Check your files and details.';
  }
  return 'Could not reach the job service reliably. The last confirmed state is shown; this does not mean the job failed.';
}
export async function jobsJson<T>(path: `/api/${string}`, init: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(15000);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const response = await fetch(path, { ...init, signal, cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new JobsApiError(response.status);
  return response.json();
}
export function postJson(body: unknown, signal?: AbortSignal): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal };
}
export function prepareJobRequest(input: JobInput, requestKey = crypto.randomUUID()): JobRequest {
  return Object.freeze({ requestKey, body: JSON.stringify({ ...input, requestKey }) });
}
export function abortableDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
export async function submitJob(request: JobRequest, signal: AbortSignal): Promise<Job> {
  for (const delay of [0, 1200, 3000]) {
    if (delay) await abortableDelay(delay, signal);
    signal.throwIfAborted();
    try {
      const result = await jobsJson<{ job: Job }>('/api/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: request.body, signal,
      });
      return result.job;
    } catch (error) {
      if (signal.aborted || !transientJobError(error) || delay === 3000) throw error;
    }
  }
  throw new Error('No job acknowledgment received.');
}
export function pollDelay(failures: number, interval: number) {
  return failures >= 5 ? null : Math.min(60000, interval * 2 ** failures);
}

export function signedUploadEndpoint(serviceUrl: string | undefined): string {
  if (!serviceUrl) throw new Error('Resumable storage is not configured.');
  const url = new URL(serviceUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Resumable storage needs a trusted HTTPS origin.');
  }
  if (/^[a-z0-9-]+\.supabase\.co$/.test(url.hostname)) url.hostname = url.hostname.replace('.supabase.co', '.storage.supabase.co');
  return `${url.origin}/storage/v1/upload/resumable`;
}
export function signedUploadOptions(target: SignedSource, serviceUrl: string): UploadOptions {
  const endpoint = signedUploadEndpoint(serviceUrl);
  if (!target.path || !target.token) throw new Error('Missing signed source authorization.');
  return {
    endpoint, chunkSize: 6 * 1024 * 1024, retryDelays: [1000, 3000, 7000],
    headers: { 'x-signature': target.token }, uploadDataDuringCreation: true,
    storeFingerprintForResuming: false, removeFingerprintOnSuccess: true,
    metadata: { bucketName: 'models', objectName: target.path, contentType: 'application/octet-stream', cacheControl: '3600' },
    onBeforeRequest(request) {
      const url = new URL(request.getURL());
      const trusted = new URL(endpoint);
      if (url.origin !== trusted.origin || !(url.pathname === trusted.pathname || url.pathname.startsWith(`${trusted.pathname}/`))) {
        throw new Error('Refusing to send a signed upload token to another endpoint.');
      }
    },
    onShouldRetry(error) {
      const status = error.originalResponse?.getStatus() ?? 0;
      return status === 0 || [408, 423, 429].includes(status) || status >= 500;
    },
  };
}
export function runSignedUpload(upload: Upload, signal: AbortSignal, onProgress: (sent: number) => void) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const finish = (error?: unknown) => { signal.removeEventListener('abort', abort); error ? reject(error) : resolve(); };
    const abort = () => { void upload.abort(false).then(() => finish(signal.reason), () => finish(signal.reason)); };
    upload.options.onProgress = sent => { if (!signal.aborted) onProgress(sent); };
    upload.options.onSuccess = () => finish();
    upload.options.onError = () => finish(new Error('Transfer interrupted. Resume in this tab to continue the same upload.'));
    signal.addEventListener('abort', abort, { once: true });
    upload.start();
  });
}
export function openJobDownload(url: string, filename: string) {
  const parsed = new URL(url, location.origin);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.origin === location.origin)) throw new Error('Invalid download link.');
  const link = document.createElement('a');
  link.href = parsed.href; link.download = filename; link.rel = 'noopener noreferrer'; link.referrerPolicy = 'no-referrer';
  document.body.append(link); link.click(); link.remove();
}
