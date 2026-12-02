import { z } from 'zod';
import { chatModels } from '@/lib/ai/models';
import { chatBudget } from '@/lib/ai/budget';

const [firstChatModel, ...otherChatModels] = chatModels.map(
  (model) => model.id,
);

export const selectedChatModelSchema = z.enum([
  firstChatModel,
  ...otherChatModels,
]);

/**
 * The only parts of a client message that reach a model: its text parts and
 * image attachments in the formats the upload route accepts.
 */
export const userMessageSchema = z.object({
  id: z.string().uuid().optional(),
  role: z.literal('user'),
  parts: z
    .array(z.object({ type: z.literal('text'), text: z.string() }))
    .max(16),
  experimental_attachments: z
    .array(
      z.object({
        url: z
          .string()
          .max(2048)
          .url()
          .refine((url) => /^https?:\/\//i.test(url)),
        name: z.string().max(1024).optional(),
        contentType: z.enum(['image/jpeg', 'image/png']),
      }),
    )
    .max(chatBudget.maxAttachmentsPerMessage)
    .optional(),
});

export type ValidatedUserMessage = z.infer<typeof userMessageSchema>;
