import type { NextRequest } from 'next/server';
import { chatFailure, chatJson, chatSession, readChatRooms, requireChatRpc } from '@/lib/chat-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const { client } = await chatSession(request);
    const { data, error } = await client.rpc('cadmium_rooms');
    requireChatRpc(error);
    return chatJson({ rooms: readChatRooms(data) });
  } catch (error) { return chatFailure(error); }
}
