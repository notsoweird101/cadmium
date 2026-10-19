import type { Metadata } from 'next';
import { Providers } from '@/components/providers';
import './globals.css';
import './community.css';
import './account-media.css';

export const metadata: Metadata = {
  title: { default: 'CADmium — Engineering, unfolded.', template: '%s · CADmium' },
  description: 'A new perspective on the things we make. Explore, inspect, and share mechanical ideas in a beautifully interactive 3D space.',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en" suppressHydrationWarning><body><Providers>{children}</Providers></body></html>;
}