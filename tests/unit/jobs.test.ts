import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Upload, UploadOptions } from 'tus-js-client';
import { jobErrorMessage, jobFinished, jobsJson, jobStage, JobsApiError, pollDelay, prepareJobRequest, runSignedUpload, signedUploadEndpoint, signedUploadOptions, submitJob, supportsBackground, uploadPercent, type JobStatus } from '../../src/lib/jobs';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('job state is a stage, never fabricated worker progress', () => {
  it.each(['queued', 'retrying', 'failed', 'cancelled', 'expired'] as JobStatus[])('status %s overrides a stale stage', status => {
    expect(jobStage({ status, stage: 'converting' })).toBe(status);
  });
  it.each(['validating', 'converting', 'thumbnail', 'packaging', 'publishing'])('projects the confirmed %s stage', stage => {
    expect(jobStage({ status: 'running', stage })).toBe(stage);
  });
  it('only a succeeded status is ready and terminal', () => {
    expect(jobStage({ status: 'running', stage: 'ready' })).toBe('queued');
    expect(jobStage({ status: 'running', stage: 'unexpected' })).toBe('queued');
    expect(jobStage({ status: 'succeeded', stage: 'publishing' })).toBe('ready');
    expect(jobFinished({ status: 'retrying' })).toBe(false);
    for (const status of ['succeeded', 'failed', 'cancelled', 'expired'] as JobStatus[]) expect(jobFinished({ status })).toBe(true);
  });
  it('only opts in a nonempty all-STEP selection with enabled resumable capability', () => {
    const capability = { enabled: true, resumableUploads: true, serverFormats: ['STEP', 'STP'] };
    expect(supportsBackground([{ name: 'part.step' }, { name: 'part.STP' }], capability)).toBe(true);
    expect(supportsBackground([{ name: 'part.step' }, { name: 'part.stl' }], capability)).toBe(false);
    expect(supportsBackground([], capability)).toBe(false);
    expect(supportsBackground([{ name: 'part.step' }], { ...capability, enabled: false })).toBe(false);
    expect(supportsBackground([{ name: 'part.step' }])).toBe(false);
    expect(supportsBackground([{ name: 'part.step' }], { ...capability, resumableUploads: false })).toBe(false);
  });
  it('reports the byte fraction, bounds it, and never rounds an unfinished upload to 100%', () => {
    expect(uploadPercent(1, 3)).toBe(33.33);
    expect(uploadPercent(999999, 1000000)).toBe(99.99);
    expect(uploadPercent(10, 10)).toBe(100);
    expect(uploadPercent(11, 10)).toBe(100);
    expect(uploadPercent(-1, 10)).toBe(0);
    expect(uploadPercent(0, 0)).toBe(0);
  });
});
describe('submission identity and bounded transport retries', () => {
  it('freezes serialized details and uses exactly the same key/body after a lost response', async () => {
    vi.useFakeTimers();
    const details = { title: 'Original title', visibility: 'private' as const };
    const request = prepareJobRequest({ kind: 'model', reservationId: 'reservation', details }, 'same-request-key');
    details.title = 'Changed later';
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('network')).mockResolvedValueOnce(new Response(JSON.stringify({ job: { id: 'job' } }), { status: 202 }));
    vi.stubGlobal('fetch', fetcher);
    const pending = submitJob(request, new AbortController().signal);
    await vi.runAllTimersAsync();
    expect((await pending).id).toBe('job');
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const call of fetcher.mock.calls) {
      expect(call[1].body).toBe(request.body);
      expect(call[1].credentials).toBe('same-origin');
      expect(JSON.parse(call[1].body)).toEqual({ kind: 'model', reservationId: 'reservation', details: { title: 'Original title', visibility: 'private' }, requestKey: 'same-request-key' });
    }
    expect(Object.isFrozen(request)).toBe(true);
  });
  it('bounds automatic attempts and preserves identity for an explicit resend', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response('', { status: 503 })));
    vi.stubGlobal('fetch', fetcher);
    const request = prepareJobRequest({ kind: 'download', modelId: 'model', versionId: 'version', format: 'original' });
    const result = submitJob(request, new AbortController().signal).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(JobsApiError); expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ job: { id: 'same-job' } }), { status: 202 }));
    expect((await submitJob(request, new AbortController().signal)).id).toBe('same-job');
    expect(new Set(fetcher.mock.calls.map(call => call[1].body)).size).toBe(1);
  });
  it('does not retry permission errors or expose server response contents', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('private-storage-token', { status: 403 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(submitJob(prepareJobRequest({ kind: 'download', modelId: 'model', versionId: null, format: 'glb' }), new AbortController().signal)).rejects.toMatchObject({ status: 403 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(jobErrorMessage(new JobsApiError(403))).toContain('no longer have access');
    expect(jobErrorMessage(new JobsApiError(410))).toContain('expired');
    expect(jobErrorMessage(new TypeError('private-storage-token'))).not.toContain('private-storage-token');
    expect(jobErrorMessage(new TypeError('offline'))).toContain('does not mean the job failed');
  });
  it('aborts a scheduled resend without another POST', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockRejectedValue(new TypeError('offline')); vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController();
    const result = submitJob(prepareJobRequest({ kind: 'download', modelId: 'model', versionId: null, format: 'glb' }), controller.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(1); controller.abort(); await vi.runAllTimersAsync();
    expect((await result).name).toBe('AbortError'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('backs polling off to 60 seconds and stops after five failures', () => {
    expect([0, 1, 2, 3, 4, 5].map(count => pollDelay(count, 6000))).toEqual([6000, 12000, 24000, 48000, 60000, null]);
  });
  it('passes cancellation into same-origin no-store fetches', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response('{}')); vi.stubGlobal('fetch', fetcher);
    const controller = new AbortController(); await jobsJson('/api/jobs', { signal: controller.signal }); controller.abort();
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetcher.mock.calls[0][1].cache).toBe('no-store');
  });
});
describe('signed TUS source transfers', () => {
  it('uses only a scoped signature, a six-MiB chunk, finite retries, and no persisted resume URL', () => {
    const options = signedUploadOptions({ path: 'owner/reservation/source_0.step', token: 'fixture-signature' }, 'https://fixture.supabase.co');
    expect(options.endpoint).toBe('https://fixture.storage.supabase.co/storage/v1/upload/resumable');
    expect(options.headers).toEqual({ 'x-signature': 'fixture-signature' });
    expect(options.chunkSize).toBe(6 * 1024 * 1024); expect(options.retryDelays).toEqual([1000, 3000, 7000]);
    expect(options.storeFingerprintForResuming).toBe(false); expect(options.removeFingerprintOnSuccess).toBe(true);
    expect(options.metadata).toMatchObject({ bucketName: 'models', objectName: 'owner/reservation/source_0.step' });
    expect(JSON.stringify(options.metadata)).not.toContain('fixture-signature');
  });
  it.each([undefined, 'http://example.com', 'https://user:password@example.com', 'https://example.com?token=secret', 'https://example.com/storage'])('rejects untrusted or secret-bearing endpoint %s', endpoint => {
    expect(() => signedUploadEndpoint(endpoint)).toThrow();
  });
  it('allows explicit local fixture origins but rejects cross-origin TUS locations', () => {
    expect(signedUploadEndpoint('http://127.0.0.1:54321')).toBe('http://127.0.0.1:54321/storage/v1/upload/resumable');
    const options = signedUploadOptions({ path: 'owner/source.step', token: 'signature' }, 'https://fixture.supabase.co');
    type Request = Parameters<NonNullable<UploadOptions['onBeforeRequest']>>[0];
    expect(() => options.onBeforeRequest!({ getURL: () => 'https://evil.example/upload' } as Request)).toThrow();
    expect(() => options.onBeforeRequest!({ getURL: () => `${options.endpoint}/same-upload` } as Request)).not.toThrow();
  });
  it('pauses without deleting the object and resumes the same in-memory Upload', async () => {
    const options: { onProgress?: (sent: number) => void; onSuccess?: () => void; onError?: () => void } = {};
    const upload = { options, start: vi.fn(), abort: vi.fn().mockResolvedValue(undefined) }, progress = vi.fn();
    const controller = new AbortController();
    const first = runSignedUpload(upload as unknown as Upload, controller.signal, progress).catch(error => error);
    options.onProgress!(17); expect(progress).toHaveBeenLastCalledWith(17); controller.abort();
    expect((await first).name).toBe('AbortError'); expect(upload.abort).toHaveBeenCalledWith(false);
    const second = runSignedUpload(upload as unknown as Upload, new AbortController().signal, progress);
    options.onSuccess!(); await second; expect(upload.start).toHaveBeenCalledTimes(2);
  });
});
