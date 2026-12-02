import {
  type UIMessage,
  appendResponseMessages,
  createDataStreamResponse,
  smoothStream,
  streamText,
} from 'ai';
import { auth } from '@/app/(auth)/auth';
import { systemPrompt } from '@/lib/ai/prompts';
import {
  deleteChatById,
  getChatById,
  getMessagesByChatId,
  reserveChatRequest,
  saveChat,
  saveMessages,
} from '@/lib/db/queries';
import {
  convertToUIMessages,
  generateUUID,
  getMostRecentUserMessage,
  getTrailingMessageId,
} from '@/lib/utils';
import { generateTitleFromUserMessage } from '@/lib/ai/title';
import { chatBudget, getClientIpKey } from '@/lib/ai/budget';
import { selectedChatModelSchema, userMessageSchema } from './schema';
import { createDocument } from '@/lib/ai/tools/create-document';
import { updateDocument } from '@/lib/ai/tools/update-document';
import { requestSuggestions } from '@/lib/ai/tools/request-suggestions';
import { getWeather } from '@/lib/ai/tools/get-weather';
import { isProductionEnvironment } from '@/lib/constants';
import { myProvider } from '@/lib/ai/providers';

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    const {
      id,
      messages,
      selectedChatModel,
    }: {
      id: string;
      messages: Array<UIMessage>;
      selectedChatModel: string;
    } = await request.json();

    const session = await auth();

    if (!session?.user?.id) {
      return new Response('Unauthorized', { status: 401 });
    }

    const mostRecentUserMessage = getMostRecentUserMessage(messages);

    if (!mostRecentUserMessage) {
      return new Response('No user message found', { status: 400 });
    }

    const parsedModel = selectedChatModelSchema.safeParse(selectedChatModel);
    const parsedMessage = userMessageSchema.safeParse(mostRecentUserMessage);

    if (!parsedModel.success || !parsedMessage.success) {
      return new Response('Invalid request', { status: 400 });
    }

    const userId = session.user.id;
    const userMessageParts = parsedMessage.data.parts;
    const userMessage: UIMessage = {
      id: parsedMessage.data.id ?? generateUUID(),
      role: 'user',
      content: '',
      parts: userMessageParts,
      experimental_attachments: parsedMessage.data.experimental_attachments,
    };

    const userMessageChars = userMessageParts.reduce(
      (total, part) => total + part.text.length,
      0,
    );

    if (userMessageChars > chatBudget.maxUserMessageChars) {
      return new Response('Message exceeds the character budget', {
        status: 429,
      });
    }

    const chat = await getChatById({ id });

    if (chat && chat.userId !== userId) {
      return new Response('Forbidden', { status: 403 });
    }

    const reserved = await reserveChatRequest({
      budgets: [
        {
          key: `user:${userId}`,
          limit: chatBudget.maxRequestsPerUserPerDay,
        },
        {
          key: `ip:${getClientIpKey(request.headers)}`,
          limit: chatBudget.maxRequestsPerIpPerDay,
        },
      ],
    });

    if (!reserved) {
      return new Response('Daily chat budget exceeded', { status: 429 });
    }

    if (!chat) {
      const title = await generateTitleFromUserMessage({
        message: userMessage,
      });

      await saveChat({ id, userId, title });
    }

    // The model sees the stored conversation, not client-supplied history, so
    // every input it gets was budgeted when it was first sent.
    const previousMessages = chat
      ? convertToUIMessages(await getMessagesByChatId({ id }))
      : [];

    await saveMessages({
      messages: [
        {
          chatId: id,
          id: userMessage.id,
          role: 'user',
          parts: userMessage.parts,
          attachments: userMessage.experimental_attachments ?? [],
          createdAt: new Date(),
        },
      ],
    });

    return createDataStreamResponse({
      execute: (dataStream) => {
        const result = streamText({
          model: myProvider.languageModel(parsedModel.data),
          system: systemPrompt({ selectedChatModel: parsedModel.data }),
          messages: [...previousMessages, userMessage],
          maxSteps: 5,
          experimental_activeTools:
            parsedModel.data === 'chat-model-reasoning'
              ? []
              : [
                  'getWeather',
                  'createDocument',
                  'updateDocument',
                  'requestSuggestions',
                ],
          experimental_transform: smoothStream({ chunking: 'word' }),
          experimental_generateMessageId: generateUUID,
          tools: {
            getWeather,
            createDocument: createDocument({ session, dataStream }),
            updateDocument: updateDocument({ session, dataStream }),
            requestSuggestions: requestSuggestions({
              session,
              dataStream,
            }),
          },
          onFinish: async ({ response }) => {
            if (session.user?.id) {
              try {
                const assistantId = getTrailingMessageId({
                  messages: response.messages.filter(
                    (message) => message.role === 'assistant',
                  ),
                });

                if (!assistantId) {
                  throw new Error('No assistant message found!');
                }

                const [, assistantMessage] = appendResponseMessages({
                  messages: [userMessage],
                  responseMessages: response.messages,
                });

                await saveMessages({
                  messages: [
                    {
                      id: assistantId,
                      chatId: id,
                      role: assistantMessage.role,
                      parts: assistantMessage.parts,
                      attachments:
                        assistantMessage.experimental_attachments ?? [],
                      createdAt: new Date(),
                    },
                  ],
                });
              } catch (_) {
                console.error('Failed to save chat');
              }
            }
          },
          experimental_telemetry: {
            isEnabled: isProductionEnvironment,
            functionId: 'stream-text',
          },
        });

        result.consumeStream();

        result.mergeIntoDataStream(dataStream, {
          sendReasoning: true,
        });
      },
      onError: () => {
        return 'Oops, an error occurred!';
      },
    });
  } catch (error) {
    return new Response('An error occurred while processing your request!', {
      status: 500,
    });
  }
}

export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');

  if (!id) {
    return new Response('Not Found', { status: 404 });
  }

  const session = await auth();

  if (!session?.user?.id) {
    return new Response('Unauthorized', { status: 401 });
  }

  try {
    const chat = await getChatById({ id });

    if (chat.userId !== session.user.id) {
      return new Response('Forbidden', { status: 403 });
    }

    const deletedChat = await deleteChatById({ id });

    return Response.json(deletedChat, { status: 200 });
  } catch (error) {
    return new Response('An error occurred while processing your request!', {
      status: 500,
    });
  }
}
