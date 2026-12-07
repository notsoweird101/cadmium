const defaultDestination = '/dashboard';
const localBase = new URL('https://cadmium.invalid');
export const resetPasswordPath = '/auth/reset-password';
export const recoverySessionCookie = 'cadmium-password-recovery';

// Validate the normalized path as well as the input: dot segments can turn an
// apparently local path into a protocol-relative path when it is reused.
export function safeAuthNext(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(value)) return defaultDestination;
  try {
    const url = new URL(value, localBase);
    const decoded = decodeURIComponent(url.pathname).toLowerCase();
    const path = new URL(decoded, localBase).pathname.replace(/\/+$/, '');
    if (url.origin !== localBase.origin || decoded.startsWith('//') || /%(?:2f|5c)|[\\\u0000-\u001f\u007f?#]/i.test(decoded) || decoded.split('/').length !== url.pathname.split('/').length ||
        path.startsWith('//') || path === '/sign-in' || path === '/auth' || path.startsWith('/auth/')) return defaultDestination;
    return url.pathname + url.search + url.hash;
  } catch { return defaultDestination; }
}

export function authSignInPath(next: string, options?: { recovery?: boolean; failure?: boolean }) {
  const query = new URLSearchParams({ next: safeAuthNext(next) });
  if (options?.recovery) query.set('mode', 'recovery');
  if (options?.failure) query.set('error', 'link');
  return `/sign-in?${query}`;
}

export function authCallbackUrl(origin: string, next: string, recovery = false) {
  const url = new URL('/auth/callback', origin);
  url.searchParams.set('next', safeAuthNext(next));
  if (recovery) url.searchParams.set('intent', 'recovery');
  return url.toString();
}

const emailTypes = ['email', 'signup', 'magiclink', 'recovery'] as const;
type EmailType = typeof emailTypes[number];
type CallbackCredential = { kind: 'code'; code: string; flowId?: string } | { kind: 'email'; hash: string; type: EmailType };
const opaque = /^[A-Za-z0-9_-]{1,512}$/;
const flowIdPattern = /^[A-Za-z0-9_-]{8,64}$/;

// Accept one provider credential only. A code's reason comes from the PKCE
// exchange, not the URL. `intent` is only a hint for the failure screen.
export function readAuthCallback(query: URLSearchParams): CallbackCredential | null {
  if (['error', 'error_code', 'error_description', 'access_token', 'refresh_token'].some(key => query.has(key)) ||
      ['code', 'token_hash', 'type', 'sb_flow_id'].some(key => query.getAll(key).length > 1)) return null;
  const code = query.get('code');
  const hash = query.get('token_hash');
  const type = query.get('type');
  const flowId = query.get('sb_flow_id');
  const emailType = emailTypes.find(value => value === type);
  if (code !== null && hash === null && opaque.test(code) && (type === null || emailType) && (flowId === null || flowIdPattern.test(flowId))) {
    return { kind: 'code', code, ...(flowId ? { flowId } : {}) };
  }
  if (code === null && hash !== null && opaque.test(hash) && emailType && flowId === null) {
    return { kind: 'email', hash, type: emailType };
  }
  return null;
}
