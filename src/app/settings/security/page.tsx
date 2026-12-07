import AccountSecurity from '@/components/account-security';

export const metadata = { title: 'Account security', referrer: 'no-referrer' as const };
export const dynamic = 'force-dynamic';

export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ password?: string }> }) {
  return <AccountSecurity passwordUpdated={(await searchParams).password === 'updated'} />;
}
