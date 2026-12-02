'use server';

import { generateText, Message } from 'ai';
import { cookies } from 'next/headers';

import { auth } from '@/app/(auth)/auth';
import {
  deleteMessagesByChatIdAfterTimestamp,
  getMessageById,
  updateChatVisiblityById,
} from '@/lib/db/queries';
import { VisibilityType } from '@/components/visibility-selector';
import { myProvider } from '@/lib/ai/providers';

export async function saveChatModelAsCookie(model: string) {
  const cookieStore = await cookies();
  cookieStore.set('chat-model', model);
}

export async function generateTitleFromUserMessage({
  message,
}: {
  message: Message;
}) {
  const { text: title } = await generateText({
    model: myProvider.languageModel('title-model'),
    system: `\n
    - you will generate a short title based on the first message a user begins a conversation with
    - ensure it is not more than 80 characters long
    - the title should be a summary of the user's message
    - do not use quotes or colons`,
    prompt: JSON.stringify(message),
  });

  return title;
}

export async function deleteTrailingMessages({ id }: { id: string }) {
  const session = await auth();

  if (!session?.user?.id) {
    throw new Error('Unauthorized');
  }

  const [message] = await getMessageById({ id });

  if (!message) {
    throw new Error('Not Found');
  }

  const deleted = await deleteMessagesByChatIdAfterTimestamp({
    chatId: message.chatId,
    userId: session.user.id,
    timestamp: message.createdAt,
  });

  if (!deleted) {
    throw new Error('Forbidden');
  }
}

export async function updateChatVisibility({
  chatId,
  visibility,
}: {
  chatId: string;
  visibility: VisibilityType;
}) {
  const session = await auth();

  if (!session?.user?.id) {
    throw new Error('Unauthorized');
  }

  if (visibility !== 'private' && visibility !== 'public') {
    throw new Error('Invalid visibility');
  }

  const updated = await updateChatVisiblityById({
    chatId,
    userId: session.user.id,
    visibility,
  });

  if (updated.length === 0) {
    throw new Error('Forbidden');
  }
}
