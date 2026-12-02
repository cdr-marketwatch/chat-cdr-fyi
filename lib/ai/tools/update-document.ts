import { DataStreamWriter, tool } from 'ai';
import { Session } from 'next-auth';
import { z } from 'zod';
import { getOwnedDocumentById } from '@/lib/db/queries';
import { documentHandlersByArtifactKind } from '@/lib/artifacts/server';

interface UpdateDocumentProps {
  session: Session;
  dataStream: DataStreamWriter;
}

export const updateDocument = ({ session, dataStream }: UpdateDocumentProps) =>
  tool({
    description: 'Update a document with the given description.',
    parameters: z.object({
      id: z.string().describe('The ID of the document to update'),
      description: z
        .string()
        .describe('The description of changes that need to be made'),
    }),
    execute: async ({ id, description }) => {
      const userId = session.user?.id;

      if (!userId) {
        return { error: 'Unauthorized' };
      }

      const result = await getOwnedDocumentById({ id, userId });

      if (result.status === 'not_found') {
        return { error: 'Document not found' };
      }

      if (result.status === 'forbidden') {
        return { error: 'Forbidden' };
      }

      const { document, ownership } = result;

      const documentHandler = documentHandlersByArtifactKind.find(
        (documentHandlerByArtifactKind) =>
          documentHandlerByArtifactKind.kind === document.kind,
      );

      if (!documentHandler) {
        throw new Error(`No document handler found for kind: ${document.kind}`);
      }

      dataStream.writeData({
        type: 'clear',
        content: document.title,
      });

      const saved = await documentHandler.onUpdateDocument({
        document,
        ownership,
        description,
        dataStream,
        session,
      });

      dataStream.writeData({ type: 'finish', content: '' });

      if (!saved) {
        return { error: 'Forbidden' };
      }

      return {
        id,
        title: document.title,
        kind: document.kind,
        content: 'The document has been updated successfully.',
      };
    },
  });
