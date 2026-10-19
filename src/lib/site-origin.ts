// Canonical origin shared by auth redirects and the owner-delete origin guard.
// Keep NEXT_PUBLIC_SITE_URL for Vercel compatibility and the browser's OAuth URL.
// Docker validates it at build and boot. No forwarded header is trusted here.
export function siteOrigin(requestUrl: string): string {
  const url = new URL(process.env.NEXT_PUBLIC_SITE_URL || new URL(requestUrl).origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('NEXT_PUBLIC_SITE_URL must be an HTTP(S) origin without credentials, path, query or fragment.');
  }
  return url.origin;
}
