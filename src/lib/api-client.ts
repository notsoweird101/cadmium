/** Same-origin CADmium API; Supabase cookies travel only to Next. */
export async function apiJson<T>(path: `/api/${string}`, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw Error(typeof payload?.error === 'string' ? payload.error : 'Could not complete the request. Please try again.');
  }
  return response.json();
}