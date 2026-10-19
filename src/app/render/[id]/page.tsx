import { notFound } from 'next/navigation';
import { findSample } from '@/lib/catalog';
import AssetRender from '@/components/asset-render';
export const metadata = { robots: { index: false, follow: false } };
export default async function RenderPage({ params }: { params: Promise<{ id: string }> }) { const { id } = await params; const sample = findSample(id); if (!sample?.kind) notFound(); return <AssetRender kind={sample.kind} />; }