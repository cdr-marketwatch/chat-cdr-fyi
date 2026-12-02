import { auth } from '@/app/(auth)/auth';
import {
  getDocumentById,
  getSuggestionsByDocumentId,
} from '@/lib/db/queries';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const documentId = searchParams.get('documentId');

  if (!documentId) {
    return new Response('Not Found', { status: 404 });
  }

  const session = await auth();

  if (!session || !session.user) {
    return new Response('Unauthorized', { status: 401 });
  }

  const document = await getDocumentById({ id: documentId });

  if (!document) {
    return Response.json([], { status: 200 });
  }

  if (document.userId !== session.user.id) {
    return new Response('Unauthorized', { status: 401 });
  }

  const suggestions = await getSuggestionsByDocumentId({
    documentId: document.id,
    userId: session.user.id,
  });

  return Response.json(suggestions, { status: 200 });
}
