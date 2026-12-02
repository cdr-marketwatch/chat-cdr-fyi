import { auth } from '@/app/(auth)/auth';
import {
  getDocumentWithOwnerById,
  getSuggestionsByDocumentId,
} from '@/lib/db/queries';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const documentId = searchParams.get('documentId');

  if (!documentId) {
    return new Response('Not Found', { status: 404 });
  }

  const session = await auth();

  if (!session?.user?.id) {
    return new Response('Unauthorized', { status: 401 });
  }

  const documentWithOwner = await getDocumentWithOwnerById({ id: documentId });

  if (!documentWithOwner) {
    return Response.json([], { status: 200 });
  }

  if (documentWithOwner.ownerVersion.userId !== session.user.id) {
    return new Response('Unauthorized', { status: 401 });
  }

  const suggestions = await getSuggestionsByDocumentId({
    documentId,
  });

  return Response.json(suggestions, { status: 200 });
}
