import { UserProfile } from '@/components/community';
export default async function Page({params}:{params:Promise<{handle:string}>}) { const {handle}=await params; return <UserProfile handle={handle}/>; }
