import type { Metadata } from 'next';
import { AdminWorkspace } from './admin-workspace';

export const metadata: Metadata = { title: 'Administration', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

export default function AdminPage() {
  return <AdminWorkspace />;
}
