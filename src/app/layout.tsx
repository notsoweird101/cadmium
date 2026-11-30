import type { Metadata } from 'next';
import { Providers } from '@/components/providers';
import './globals.css';
import './community.css';
import './account-media.css';
import './product-upgrade.css';
import './jobs.css';
import { JobProvider } from '@/components/job-provider';
import {ErrorMonitor} from '@/components/error-monitor';

export const metadata: Metadata = {
  title: { default: 'CADmium — Engineering, unfolded.', template: '%s · CADmium' },
  description: 'A new perspective on the things we make. Explore, inspect, and share mechanical ideas in a beautifully interactive 3D space.',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en" suppressHydrationWarning><body><Providers><JobProvider><ErrorMonitor/>{children}</JobProvider></Providers></body></html>;
}