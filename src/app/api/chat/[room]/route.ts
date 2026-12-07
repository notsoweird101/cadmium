import type { NextRequest } from 'next/server';
import { storageAdmin } from '@/lib/server';
import { chatAal2, chatBefore, chatFailure, chatJson, chatRoomId, chatSession, chatWriteBody, ChatRequestError, readChatHistory, record, requireChatRpc } from '@/lib/chat-api';
import { canonicalChatId, CHAT_VISIBLE_LIMIT, inspectChatText } from '@/lib/chat';
import { createChatCipher } from '@/lib/chat-crypto';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type Context = { params: Promise<{ room: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  try {
    const { client, actor } = await chatSession(request);
    const room = chatRoomId((await params).room), before = chatBefore(request);
    const aal2 = await chatAal2(client);
    const { data, error } = await storageAdmin().rpc('cadmium_chat_history', {
      p_actor: actor, p_room: room, p_before: before, p_aal2: aal2,
    });
    requireChatRpc(error);
    return chatJson(readChatHistory(data, room, before));
  } catch (error) { return chatFailure(error); }
}

export async function POST(request: NextRequest, { params }: Context) {
  try {
    const { client, actor } = await chatSession(request);
    const room = chatRoomId((await params).room);
    const { id, body } = await chatWriteBody(request);
    if (typeof body !== 'string') throw new ChatRequestError(400, 'Enter a message.');
    const text = inspectChatText(body);
    if (text.issue === 'empty') throw new ChatRequestError(400, 'Enter a message.');
    if (text.issue === 'invalid') throw new ChatRequestError(400, 'This message contains unsupported characters.');
    if (text.issue === 'limit') throw new ChatRequestError(400, `Messages can contain up to ${CHAT_VISIBLE_LIMIT} characters and must fit the text size limit.`);
    const encrypted = createChatCipher().encrypt(text.body, { roomId: room, authorId: actor, messageId: id });
    const aal2 = await chatAal2(client);
    const { data, error } = await storageAdmin().rpc('cadmium_chat_send', {
      p_actor: actor, p_room: room, p_id: id, p_body: encrypted, p_aal2: aal2,
    });
    requireChatRpc(error);
    if (canonicalChatId(record(data)?.id) !== id) throw new ChatRequestError(503);
    return chatJson({ id });
  } catch (error) { return chatFailure(error); }
}

export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    const { client, actor } = await chatSession(request);
    const room = chatRoomId((await params).room);
    const { id } = await chatWriteBody(request);
    const aal2 = await chatAal2(client);
    const { data, error } = await storageAdmin().rpc('cadmium_chat_remove', {
      p_actor: actor, p_room: room, p_id: id, p_aal2: aal2,
    });
    requireChatRpc(error);
    if (record(data)?.ok !== true) throw new ChatRequestError(503);
    return chatJson({ ok: true });
  } catch (error) { return chatFailure(error); }
}
