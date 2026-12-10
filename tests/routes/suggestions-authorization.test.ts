import { randomUUID } from 'node:crypto';

import { generateUUID } from '@/lib/utils';
import type { APIRequestContext } from '@playwright/test';
import postgres from 'postgres';
import { expect, test } from '../fixtures';

const adaOriginalText = 'Ada original sentence about the orchard gate.';
const adaSecondOriginalText =
  'Ada second original sentence about the orchard gate.';
const adaSuggestedText = 'Ada suggested rewrite of the orchard gate sentence.';
const babbageOriginalText = 'Babbage original sentence about the copper key.';
const babbageSuggestedText =
  'Babbage suggested rewrite of the copper key sentence.';

type StoredDocument = {
  id: string;
  createdAt: Date;
  userId: string;
};

let adaDocument: StoredDocument;
let babbageDocument: StoredDocument;
let publicChatId: string;
let actionId: string;

function database() {
  const url = process.env.POSTGRES_URL;
  if (!url) {
    throw new Error('POSTGRES_URL is not defined');
  }

  return postgres(url, { max: 1 });
}

async function suggestionCount() {
  const sql = database();

  try {
    const [row] = await sql<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM "Suggestion"
    `;
    return Number(row.count);
  } finally {
    await sql.end();
  }
}

async function storedDocument(id: string): Promise<StoredDocument> {
  const sql = database();

  try {
    const [row] = await sql<StoredDocument[]>`
      SELECT id, "createdAt", "userId"
      FROM "Document"
      WHERE id = ${id}
      ORDER BY "createdAt" DESC
      LIMIT 1
    `;

    if (!row) {
      throw new Error(`Document ${id} was not stored`);
    }

    return row;
  } finally {
    await sql.end();
  }
}

async function insertSuggestion({
  document,
  originalText,
  suggestedText,
}: {
  document: StoredDocument;
  originalText: string;
  suggestedText: string;
}) {
  const sql = database();

  try {
    await sql`
      INSERT INTO "Suggestion" (
        id,
        "documentId",
        "documentCreatedAt",
        "originalText",
        "suggestedText",
        description,
        "isResolved",
        "userId",
        "createdAt"
      ) VALUES (
        ${randomUUID()},
        ${document.id},
        ${document.createdAt},
        ${originalText},
        ${suggestedText},
        ${'clarity'},
        ${false},
        ${document.userId},
        ${new Date()}
      )
    `;
  } finally {
    await sql.end();
  }
}

async function insertPublicChat({
  ownerId,
  documentId,
}: {
  ownerId: string;
  documentId: string;
}) {
  const sql = database();
  const chatId = generateUUID();
  const createdAt = new Date();
  const parts = [
    {
      type: 'tool-invocation',
      toolInvocation: {
        toolName: 'requestSuggestions',
        toolCallId: 'call_suggestions',
        state: 'result',
        result: {
          id: documentId,
          title: 'Private Essay',
          kind: 'text',
          message: 'Suggestions have been added to the document',
        },
      },
    },
  ];

  try {
    await sql`
      INSERT INTO "Chat" (id, "createdAt", title, "userId", visibility)
      VALUES (${chatId}, ${createdAt}, ${'Shared chat'}, ${ownerId}, ${'public'})
    `;
    await sql`
      INSERT INTO "Message_v2" (id, "chatId", role, parts, attachments, "createdAt")
      VALUES (
        ${generateUUID()},
        ${chatId},
        ${'assistant'},
        ${sql.json(parts)},
        ${sql.json([])},
        ${createdAt}
      )
    `;
  } finally {
    await sql.end();
  }

  return chatId;
}

function origin() {
  const port = process.env.PORT || 3000;
  return `http://localhost:${port}`;
}

async function findGetSuggestionsActionId(
  request: APIRequestContext,
  chatId: string,
) {
  const page = await request.get(`/chat/${chatId}`);
  expect(page.status()).toBe(200);
  const html = await page.text();
  const queue = [...html.matchAll(/src="(\/[^"]+\.js)"/g)].map(
    (match) => match[1],
  );
  const seen = new Set<string>();
  const actionPattern = /"([0-9a-fA-F]+)":"getSuggestions"/;

  while (queue.length > 0 && seen.size < 80) {
    const src = queue.shift();
    if (!src || seen.has(src)) {
      continue;
    }

    seen.add(src);
    const script = await request.get(src);
    const source = await script.text();
    const found = source.match(actionPattern);
    if (found) {
      return { actionId: found[1], html };
    }

    for (const match of source.matchAll(/static\/chunks\/[^"'\\\s]+\.js/g)) {
      queue.push(`/${match[0]}`);
    }
  }

  throw new Error(
    'getSuggestions action id was not exposed by the shared chat bundle',
  );
}

async function invokeGetSuggestions(
  request: APIRequestContext,
  documentId: string,
) {
  return request.post(`/chat/${publicChatId}`, {
    headers: {
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Next-Action': actionId,
      Origin: origin(),
    },
    data: JSON.stringify([{ documentId }]),
  });
}

function expectNoForeignSuggestion(
  body: string,
  originalText: string,
  suggestedText: string,
  ownerId: string,
) {
  expect(body).not.toContain(originalText);
  expect(body).not.toContain(suggestedText);
  expect(body).not.toContain(ownerId);
}

test.describe('suggestion lookup authorization', () => {
  test.beforeAll(async ({ adaContext, babbageContext }) => {
    const adaDocumentId = generateUUID();
    const adaResponse = await adaContext.request.post(
      `/api/document?id=${adaDocumentId}`,
      {
        data: {
          title: 'Private Essay',
          kind: 'text',
          content: 'Draft placeholder',
        },
      },
    );
    expect(adaResponse.status()).toBe(200);
    adaDocument = await storedDocument(adaDocumentId);
    await insertSuggestion({
      document: adaDocument,
      originalText: adaOriginalText,
      suggestedText: adaSuggestedText,
    });
    await insertSuggestion({
      document: adaDocument,
      originalText: adaSecondOriginalText,
      suggestedText: adaSuggestedText,
    });

    const babbageDocumentId = generateUUID();
    const babbageResponse = await babbageContext.request.post(
      `/api/document?id=${babbageDocumentId}`,
      {
        data: {
          title: 'Babbage Notes',
          kind: 'text',
          content: 'Draft placeholder',
        },
      },
    );
    expect(babbageResponse.status()).toBe(200);
    babbageDocument = await storedDocument(babbageDocumentId);
    await insertSuggestion({
      document: babbageDocument,
      originalText: babbageOriginalText,
      suggestedText: babbageSuggestedText,
    });

    publicChatId = await insertPublicChat({
      ownerId: adaDocument.userId,
      documentId: adaDocument.id,
    });

    const discovered = await findGetSuggestionsActionId(
      adaContext.request,
      publicChatId,
    );
    actionId = discovered.actionId;
  });

  test('a shared chat reveals the document id and the suggestion action', async ({
    request,
  }) => {
    const discovered = await findGetSuggestionsActionId(request, publicChatId);
    actionId = discovered.actionId;

    expect(discovered.html).toContain(adaDocument.id);
    expect(discovered.html).not.toContain(adaOriginalText);
    expect(discovered.html).not.toContain(adaSecondOriginalText);
    expect(discovered.html).not.toContain(adaDocument.userId);
  });

  test('an anonymous visitor cannot read suggestions for that document id', async ({
    request,
  }) => {
    const before = await suggestionCount();
    const response = await invokeGetSuggestions(request, adaDocument.id);
    const body = await response.text();

    expectNoForeignSuggestion(
      body,
      adaOriginalText,
      adaSuggestedText,
      adaDocument.userId,
    );
    expect(body).not.toContain(adaSecondOriginalText);
    expect(await suggestionCount()).toBe(before);
  });

  test("another signed-in account cannot read the document owner's suggestions", async ({
    babbageContext,
  }) => {
    const response = await invokeGetSuggestions(
      babbageContext.request,
      adaDocument.id,
    );
    const body = await response.text();

    expectNoForeignSuggestion(
      body,
      adaOriginalText,
      adaSuggestedText,
      adaDocument.userId,
    );
    expect(body).not.toContain(adaSecondOriginalText);
    expect(body).not.toContain(babbageOriginalText);
  });

  test('the owner can read suggestions for their own document only', async ({
    adaContext,
  }) => {
    const ownResponse = await invokeGetSuggestions(
      adaContext.request,
      adaDocument.id,
    );
    const ownBody = await ownResponse.text();

    expect(ownBody).toContain(adaOriginalText);
    expect(ownBody).toContain(adaSecondOriginalText);
    expect(ownBody).toContain(adaSuggestedText);
    expect(ownBody).not.toContain(babbageOriginalText);
    expect(ownBody).not.toContain(babbageSuggestedText);
    expect(ownBody).not.toContain(babbageDocument.userId);
  });

  test("the owner cannot read another account's suggestions by document id", async ({
    adaContext,
  }) => {
    const foreignResponse = await invokeGetSuggestions(
      adaContext.request,
      babbageDocument.id,
    );
    const foreignBody = await foreignResponse.text();

    expectNoForeignSuggestion(
      foreignBody,
      babbageOriginalText,
      babbageSuggestedText,
      babbageDocument.userId,
    );
    expect(foreignBody).not.toContain(adaOriginalText);
  });

  test("the suggestions HTTP route does not return another account's rows", async ({
    request,
    babbageContext,
  }) => {
    const anonymous = await request.get(
      `/api/suggestions?documentId=${adaDocument.id}`,
      { maxRedirects: 0 },
    );
    expect(anonymous.status()).toBe(307);
    expect(await anonymous.text()).not.toContain(adaOriginalText);

    const otherAccount = await babbageContext.request.get(
      `/api/suggestions?documentId=${adaDocument.id}`,
    );
    const otherBody = await otherAccount.text();
    expect(otherAccount.status()).toBe(401);
    expect(otherBody).not.toContain(adaOriginalText);
    expect(otherBody).not.toContain(adaDocument.userId);
  });
});
