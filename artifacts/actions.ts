'use server';

import { auth } from '@/app/(auth)/auth';
import {
  getDocumentWithOwnerById,
  getSuggestionsByDocumentId,
} from '@/lib/db/queries';

export async function getSuggestions({ documentId }: { documentId: string }) {
  const session = await auth();

  if (!session?.user?.id) {
    return [];
  }

  const documentWithOwner = await getDocumentWithOwnerById({ id: documentId });

  if (documentWithOwner?.ownerVersion.userId !== session.user.id) {
    return [];
  }

  const suggestions = await getSuggestionsByDocumentId({ documentId });
  return suggestions ?? [];
}
