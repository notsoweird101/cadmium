import ModelViewer from '@/components/model-viewer';
import { findSample } from '@/lib/catalog';
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) { const { id } = await params; return { title: findSample(id)?.title ?? 'Model viewer' }; }
export default async function ModelPage({ params }: { params: Promise<{ id: string }> }) { const { id } = await params; return <ModelViewer id={id} />; }