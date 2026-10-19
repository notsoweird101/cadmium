import Link from 'next/link';
export function Brand({ light = false }: { light?: boolean }) {
  return <Link href="/" className={`brand ${light ? 'brand-light' : ''}`} aria-label="CADmium home">
    <svg viewBox="0 0 32 36" width="29" height="33" fill="none" aria-hidden="true"><path d="M16 2 30 10v16l-14 8L2 26V10L16 2Z" stroke="currentColor" strokeWidth="2.3"/><path d="m2 10 14 8 14-8M16 18v16M9 14V6m14 8V6M9 22l14-8" stroke="currentColor" strokeWidth="2.3"/></svg>
    <span>CAD<span className="brand-lightweight">mium</span><sup>®</sup></span>
  </Link>;
}