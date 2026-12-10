import { auth } from '@/app/(auth)/auth';
import { getSuggestionsByDocumentId } from '@/lib/db/queries';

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

  const userId = session.user.id;

  const suggestions = await getSuggestionsByDocumentId({
    documentId,
  });

  if (suggestions.length === 0) {
    return Response.json([], { status: 200 });
  }

  if (
    suggestions.some(
      (suggestion) =>
        suggestion.userId !== userId || suggestion.documentUserId !== userId,
    )
  ) {
    return new Response('Unauthorized', { status: 401 });
  }

  return Response.json(
    suggestions.map(({ documentUserId, ...suggestion }) => suggestion),
    { status: 200 },
  );
}
