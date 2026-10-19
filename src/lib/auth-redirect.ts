// Keep auth return paths on this origin. Never accept protocol-relative URLs,
// backslashes, control characters, or a nested sign-in/callback loop.
export function safeAuthNext(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020]/.test(value)) return '/dashboard';
  try {
    const base = new URL('https://cadmium.invalid');
    const url = new URL(value, base);
    if (url.origin !== base.origin || url.pathname === '/sign-in' || url.pathname.startsWith('/auth/')) return '/dashboard';
    return url.pathname + url.search + url.hash;
  } catch { return '/dashboard'; }
}