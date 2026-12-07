import type { Metadata } from 'next';
import { ChatWorkspace } from './chat-workspace';

export const metadata: Metadata = { title: 'Chat' };

export default function ChatPage() {
  return <ChatWorkspace />;
}
