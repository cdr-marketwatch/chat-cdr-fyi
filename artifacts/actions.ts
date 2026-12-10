'use server';

import { auth } from '@/app/(auth)/auth';
import { getSuggestionsByDocumentIdAndUserId } from '@/lib/db/queries';

export async function getSuggestions({ documentId }: { documentId: string }) {
  if (typeof documentId !== 'string' || documentId.length === 0) {
    return [];
  }

  const session = await auth();

  if (!session?.user?.id) {
    return [];
  }

  return await getSuggestionsByDocumentIdAndUserId({
    documentId,
    userId: session.user.id,
  });
}
