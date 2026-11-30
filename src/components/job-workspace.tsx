'use client';
import Link from 'next/link';
import { PlatformHeader } from './platform-header';
import { useApp } from './providers';
import { useJobResource, useJobs } from './job-provider';
import { JobCard } from './job-card';
import { NotificationInbox } from './notification-inbox';
import { jobErrorMessage, jobFinished, type Job } from '@/lib/jobs';

export function JobWorkspace({ id }: { id?: string }) {
  const { user, authReady } = useApp();
  const { enabled, checking, note, refreshCapability } = useJobs();
  const resource = useJobResource<{ job?: Job; jobs?: Job[] }>(id ? `/api/jobs/${encodeURIComponent(id)}` : '/api/jobs', Boolean(user && enabled), 6000, data => Boolean(id && data.job && jobFinished(data.job)));
  const jobs = id ? resource.data?.job ? [resource.data.job] : [] : resource.data?.jobs?.slice(0, 50) ?? [];
  const returnPath = id ? `/jobs/${encodeURIComponent(id)}` : '/jobs';
  return <><PlatformHeader/><main className="jobs-page page-enter">
    <div className="page-heading"><span className="eyebrow">WORK THAT KEEPS GOING</span><h1>{id ? 'Behind the scenes.' : 'Your background jobs.'}</h1><p>Original files first. Processing second. Ready means prepared—not downloaded to your device.</p></div>
    <nav className="job-actions" aria-label="Jobs navigation"><Link className="button small secondary" href={id ? '/jobs' : '/upload'}>{id ? 'All jobs & notifications' : 'Upload a model'}</Link>{!id && enabled && <a className="text-button accent-text" href="#notifications">In-app notifications ↓</a>}</nav>
    {!authReady ? <p role="status">Checking your account…</p> : !user ? <div className="service-notice"><Link className="accent-text" href={`/sign-in?next=${encodeURIComponent(returnPath)}`}>Sign in to see your jobs and notifications →</Link></div> : !enabled ? <div className="service-notice" role="status">{note} <button className="text-button accent-text" disabled={checking} onClick={refreshCapability}>Check availability</button></div> : <>
      <section aria-label={id ? 'Job details' : 'Latest jobs'}>
        <div className="jobs-section-heading"><h2>{id ? 'Confirmed server state' : 'Latest 50 jobs'}</h2><button className="text-button accent-text" disabled={resource.loading} onClick={resource.refresh}>Refresh jobs</button></div>
        {resource.error != null && <p className="service-notice" role="status">{jobErrorMessage(resource.error)} Use Refresh jobs to check again.</p>}
        {!resource.data && !resource.error && <p role="status">Loading jobs…</p>}
        {resource.data && !jobs.length && <p>No jobs yet. Supported STEP uploads and signed-in model downloads will appear here.</p>}
        <div className="job-list">{jobs.map(job => <JobCard key={`${user.id}:${job.id}`} job={job} detail={Boolean(id)} onChange={resource.refresh}/>)}</div>
      </section>
      {!id && <NotificationInbox key={user.id}/>}
    </>}
  </main></>;
}
