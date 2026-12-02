import type { APIRequestContext } from '@playwright/test';
import postgres from 'postgres';
import { generateUUID } from '@/lib/utils';
import { expect, test } from '../fixtures';

const sql = postgres(process.env.POSTGRES_URL ?? '', { max: 1 });

async function suggestionCount(documentId: string) {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count
    from "Suggestion"
    where "documentId" = ${documentId}::uuid
  `;

  return Number(row.count);
}

async function documentVersionCount(documentId: string) {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count
    from "Document"
    where id = ${documentId}::uuid
  `;

  return Number(row.count);
}

async function createDocument(
  request: APIRequestContext,
  draft: { title: string; kind: string; content: string },
) {
  const id = generateUUID();
  const response = await request.post(`/api/document?id=${id}`, {
    data: draft,
  });
  expect(response.status()).toBe(200);

  return id;
}

async function postChat(request: APIRequestContext, text: string) {
  const response = await request.post('/api/chat', {
    data: {
      id: generateUUID(),
      messages: [
        {
          id: generateUUID(),
          role: 'user',
          content: text,
          parts: [{ type: 'text', text }],
        },
      ],
      selectedChatModel: 'chat-model',
    },
  });
  const body = await response.text();

  return { status: response.status(), body };
}

test.describe('document tool authorization', () => {
  test.afterAll(async () => {
    await sql.end();
  });

  test('the owner can request suggestions for their own document', async ({
    adaContext,
  }) => {
    const secret = 'Ada private sentence about the violet harbor lantern.';
    const documentId = await createDocument(adaContext.request, {
      title: 'Ada owned note',
      kind: 'text',
      content: secret,
    });

    const { status, body } = await postChat(
      adaContext.request,
      `Request suggestions for document ${documentId}`,
    );

    expect(status).toBe(200);
    expect(body).toContain(secret);
    expect(body).toContain('Suggestions have been added to the document');
    expect(await suggestionCount(documentId)).toBe(1);
  });

  test('another signed-in user cannot request suggestions for a document they do not own', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'Victim sentence stored only on Ada document 771.';
    const documentId = await createDocument(adaContext.request, {
      title: 'Ada confidential 771',
      kind: 'text',
      content: secret,
    });

    await createDocument(babbageContext.request, {
      title: 'Babbage own note',
      kind: 'text',
      content: 'Babbage sentence that must not authorize Ada.',
    });

    const { body } = await postChat(
      babbageContext.request,
      `Request suggestions for document ${documentId}`,
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);
    expect(body).not.toContain('Suggestions have been added to the document');
    expect(await suggestionCount(documentId)).toBe(0);
  });

  test('another signed-in user cannot update a text document they do not own', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'Victim text body stored only on Ada document 772.';
    const title = 'Ada confidential text 772';
    const documentId = await createDocument(adaContext.request, {
      title,
      kind: 'text',
      content: secret,
    });

    const { body } = await postChat(
      babbageContext.request,
      `Update document ${documentId}`,
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);
    expect(body).not.toContain(title);
    expect(body).not.toContain('The document has been updated successfully.');
    expect(await documentVersionCount(documentId)).toBe(1);
  });

  test('another signed-in user cannot update a code document they do not own', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'victim_code_secret_773 = True';
    const title = 'Ada confidential code 773';
    const documentId = await createDocument(adaContext.request, {
      title,
      kind: 'code',
      content: secret,
    });

    const { body } = await postChat(
      babbageContext.request,
      `Update document ${documentId}`,
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);
    expect(body).not.toContain(title);
    expect(body).not.toContain('The document has been updated successfully.');
    expect(await documentVersionCount(documentId)).toBe(1);
  });

  test('another signed-in user cannot update a sheet document they do not own', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'victim,sheet,secret,774';
    const title = 'Ada confidential sheet 774';
    const documentId = await createDocument(adaContext.request, {
      title,
      kind: 'sheet',
      content: secret,
    });

    const { body } = await postChat(
      babbageContext.request,
      `Update document ${documentId}`,
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);
    expect(body).not.toContain(title);
    expect(body).not.toContain('The document has been updated successfully.');
    expect(await documentVersionCount(documentId)).toBe(1);
  });

  test('another signed-in user cannot update an image document they do not own', async ({
    adaContext,
    babbageContext,
  }) => {
    const secret = 'victim-image-bytes-775';
    const title = 'Ada confidential image 775';
    const documentId = await createDocument(adaContext.request, {
      title,
      kind: 'image',
      content: secret,
    });

    const { body } = await postChat(
      babbageContext.request,
      `Update document ${documentId}`,
    );

    expect(body).toContain('Forbidden');
    expect(body).not.toContain(secret);
    expect(body).not.toContain(title);
    expect(body).not.toContain('The document has been updated successfully.');
    expect(await documentVersionCount(documentId)).toBe(1);
  });
});
