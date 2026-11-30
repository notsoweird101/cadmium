import { JobWorkspace } from '@/components/job-workspace';
export const metadata = { title: 'Background job' };
export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <JobWorkspace id={id}/>;
}
