import 'server-only';

import { generateText, type Message } from 'ai';
import { myProvider } from './providers';

// Kept out of 'use server' modules so it is reachable only from the budgeted
// chat route, never as a client-callable server action.
export async function generateTitleFromUserMessage({
  message,
}: {
  message: Pick<Message, 'role' | 'parts' | 'experimental_attachments'>;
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
