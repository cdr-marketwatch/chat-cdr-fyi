import type { APIRequestContext } from '@playwright/test';
import { generateUUID } from '@/lib/utils';
import { expect, test } from '../fixtures';
import {
  requestSuggestionsUserText,
  updateDocumentUserText,
} from '../prompts/utils';

type ArtifactKind = 'text' | 'code' | 'sheet' | 'image';

async function createOwnedDocument(
  request: APIRequestContext,
  draft: { title: string; kind: ArtifactKind; content: string },
) {
  const id = generateUUID();
  const response = await request.post(`/api/document?id=${id}`, {
    data: draft,
  });
  expect(response.status()).toBe(200);
  return id;
}

async function readDocuments(request: APIRequestContext, id: string) {
  const response = await request.get(`/api/document?id=${id}`);
  expect(response.status()).toBe(200);
  return response.json();
}

async function postChat(request: APIRequestContext, text: string) {
  const response = await request.post('/api/chat', {
    data: {
      id: generateUUID(),
      selectedChatModel: 'chat-model',
      messages: [
        {
          id: generateUUID(),
          role: 'user',
          content: text,
          parts: [{ type: 'text', text }],
        },
      ],
    },
  });
  expect(response.status()).toBe(200);
  return response.text();
}

test.describe('document tool authorization', () => {
  test('the owner can update their own text document through chat', async ({
    adaContext,
  }) => {
    const secret = 'owner-text-secret-a1b2c3d4';
    const documentId = await createOwnedDocument(adaContext.request, {
      title: 'Owner notes',
      kind: 'text',
      content: secret,
    });

    const body = await postChat(
      adaContext.request,
      updateDocumentUserText(documentId),
    );

    expect(body).toContain(secret);

    const versions = await readDocuments(adaContext.request, documentId);
    expect(versions.length).toBeGreaterThan(1);
    expect(versions.at(-1)?.content).toContain(secret);
    expect(versions.at(-1)?.userId).toBe(versions[0]?.userId);
  });

  for (const kind of ['text', 'code', 'sheet'] as const) {
    test(`another signed-in user cannot update a ${kind} document`, async ({
      adaContext,
      babbageContext,
    }) => {
      const secret = `victim-${kind}-secret-e4f5a6b7`;
      const documentId = await createOwnedDocument(adaContext.request, {
        title: `Victim ${kind}`,
        kind,
        content: secret,
      });

      const body = await postChat(
        babbageContext.request,
        updateDocumentUserText(documentId),
      );

      expect(body).toContain('Forbidden');
      expect(body).not.toContain(secret);

      const versions = await readDocuments(adaContext.request, documentId);
      expect(versions).toHaveLength(1);
      expect(versions[0]?.content).toBe(secret);
      expect(versions[0]?.userId).toBeTruthy();
    });
  }

  test('another signed-in user cannot update an image document', async ({
    adaContext,
    babbageContext,
  }) => {
    const title = 'victim-image-title-c8d9e0f1';
    const content = 'victim-image-bytes-c8d9e0f1';
    const documentId = await createOwnedDocument(adaContext.request, {
      title,
      kind: 'image',
      content,
    });

    const body = await postChat(
      babbageContext.request,
      updateDocumentUserText(documentId),
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(title);
    expect(body).not.toContain(content);

    const versions = await readDocuments(adaContext.request, documentId);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.content).toBe(content);
    expect(versions[0]?.title).toBe(title);
  });

  test('another signed-in user cannot request suggestions for a document', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'victim-suggestion-secret-11223344';
    const documentId = await createOwnedDocument(adaContext.request, {
      title: 'Victim draft',
      kind: 'text',
      content: secret,
    });

    const body = await postChat(
      babbageContext.request,
      requestSuggestionsUserText(documentId),
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);

    const versions = await readDocuments(adaContext.request, documentId);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.content).toBe(secret);

    const suggestions = await babbageContext.request.get(
      `/api/suggestions?documentId=${documentId}`,
    );
    expect(suggestions.status()).toBe(200);
    const saved = await suggestions.json();
    expect(JSON.stringify(saved)).not.toContain(secret);
  });
});
