import { randomBytes, randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  expect,
  test,
} from '@playwright/test';
import postgres from 'postgres';

const baseURL = 'http://localhost:3000';

type Account = {
  email: string;
  userId: string;
  context: BrowserContext;
  page: Page;
  request: APIRequestContext;
};

type SeededChat = {
  id: string;
  secret: string;
  attachmentName: string;
  messageIds: string[];
};

let sql: postgres.Sql;
let owner: Account;
let attacker: Account;
let anonymousContext: BrowserContext;
let anonymous: APIRequestContext;
let actionIds: Record<string, string>;

test.beforeAll(async ({ browser }) => {
  if (!process.env.POSTGRES_URL) {
    throw new Error('POSTGRES_URL is not defined');
  }

  sql = postgres(process.env.POSTGRES_URL);
  owner = await registerAccount(browser, 'owner');
  attacker = await registerAccount(browser, 'attacker');
  anonymousContext = await browser.newContext();
  anonymous = anonymousContext.request;

  const attackerChat = await seedChat({
    userId: attacker.userId,
    texts: ['attacker-visible-transcript'],
  });
  actionIds = await actionIdsFromChatPage(attacker.page, attackerChat.id);
});

test.afterAll(async () => {
  await owner?.context.close();
  await attacker?.context.close();
  await anonymousContext?.close();
  await sql?.end();
});

test('a signed-in user cannot publish another user private chat', async () => {
  const victim = await seedChat({
    userId: owner.userId,
    texts: ['victim-private-transcript'],
  });
  const attackerChat = await seedChat({
    userId: attacker.userId,
    texts: ['attacker-must-stay-private'],
  });

  await expectPrivate(victim);

  const response = await postAction(
    attacker.request,
    actionIds.updateChatVisibility,
    {
      chatId: victim.id,
      visibility: 'public',
    },
    `/chat/${victim.id}`,
  );
  expect(response.status()).not.toBe(307);

  expect(await visibilityOf(victim.id)).toBe('private');
  expect(await visibilityOf(attackerChat.id)).toBe('private');
  await expectPrivate(victim);
});

test('an anonymous post to /login cannot publish another user private chat', async () => {
  const victim = await seedChat({
    userId: owner.userId,
    texts: ['anonymous-victim-transcript'],
  });

  await expectPrivate(victim);

  const response = await postAction(
    anonymous,
    actionIds.updateChatVisibility,
    {
      chatId: victim.id,
      visibility: 'public',
    },
    '/login',
  );
  expect(response.status()).not.toBe(307);

  expect(await visibilityOf(victim.id)).toBe('private');
  await expectPrivate(victim);
});

test('the chat owner can publish that same chat for anonymous readers', async () => {
  const own = await seedChat({
    userId: owner.userId,
    texts: ['owner-published-transcript'],
  });

  await postAction(
    owner.request,
    actionIds.updateChatVisibility,
    {
      chatId: own.id,
      visibility: 'public',
    },
    `/chat/${own.id}`,
  );

  expect(await visibilityOf(own.id)).toBe('public');

  const response = await anonymous.get(`${baseURL}/chat/${own.id}`);
  const body = await response.text();
  expect(response.status()).toBe(200);
  expect(body).toContain(own.secret);
  expect(body).toContain(own.attachmentName);
});

test('a signed-in user cannot delete another user messages', async () => {
  const victim = await seedChat({
    userId: owner.userId,
    texts: ['victim-message-one', 'victim-message-two'],
  });
  const attackerChat = await seedChat({
    userId: attacker.userId,
    texts: ['attacker-message-one', 'attacker-message-two'],
  });

  const response = await postAction(
    attacker.request,
    actionIds.deleteTrailingMessages,
    {
      id: victim.messageIds[0],
    },
    `/chat/${attackerChat.id}`,
  );
  expect(response.status()).not.toBe(307);

  expect(await messageIds(victim.id)).toEqual(victim.messageIds);
  expect(await messageIds(attackerChat.id)).toEqual(attackerChat.messageIds);
});

test('an anonymous post to /login cannot delete another user messages', async () => {
  const victim = await seedChat({
    userId: owner.userId,
    texts: ['anon-delete-one', 'anon-delete-two'],
  });

  const response = await postAction(
    anonymous,
    actionIds.deleteTrailingMessages,
    {
      id: victim.messageIds[0],
    },
    '/login',
  );
  expect(response.status()).not.toBe(307);

  expect(await messageIds(victim.id)).toEqual(victim.messageIds);
});

test('the chat owner can delete trailing messages in that same chat', async () => {
  const own = await seedChat({
    userId: owner.userId,
    texts: ['owner-keep', 'owner-drop'],
  });

  await postAction(
    owner.request,
    actionIds.deleteTrailingMessages,
    {
      id: own.messageIds[1],
    },
    `/chat/${own.id}`,
  );

  expect(await messageIds(own.id)).toEqual([own.messageIds[0]]);
});

test('a signed-in user cannot read another user suggestions', async () => {
  const victim = await seedSuggestion(owner.userId, 'victim-suggestion-text');
  const own = await seedSuggestion(attacker.userId, 'attacker-suggestion-text');

  const response = await postAction(
    attacker.request,
    actionIds.getSuggestions,
    { documentId: victim.documentId },
    `/chat/${own.documentId}`,
  );
  const body = await response.text();
  expect(response.status()).not.toBe(307);

  expect(body).not.toContain(victim.suggestedText);
  expect(body).not.toContain(victim.documentId);
});

test('an anonymous post to /login cannot read another user suggestions', async () => {
  const victim = await seedSuggestion(owner.userId, 'anon-suggestion-text');

  const response = await postAction(
    anonymous,
    actionIds.getSuggestions,
    { documentId: victim.documentId },
    '/login',
  );
  const body = await response.text();
  expect(response.status()).not.toBe(307);

  expect(body).not.toContain(victim.suggestedText);
  expect(body).not.toContain(victim.documentId);
});

test('the document owner can read suggestions for that same document', async () => {
  const own = await seedSuggestion(owner.userId, 'owner-suggestion-text');

  const response = await postAction(
    owner.request,
    actionIds.getSuggestions,
    { documentId: own.documentId },
    `/chat/${own.documentId}`,
  );
  const body = await response.text();

  expect(body).toContain(own.suggestedText);
  expect(body).toContain(own.documentId);
});

async function registerAccount(
  browser: Browser,
  name: string,
): Promise<Account> {
  const email = `${name}-${randomUUID()}@example.com`;
  const password = randomBytes(18).toString('base64url');
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto(`${baseURL}/register`);
  await page.getByPlaceholder('user@acme.com').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign Up' }).click();
  await expect(page.getByTestId('toast')).toContainText(
    'Account created successfully!',
  );

  const [row] = await sql<{ id: string }[]>`
    select id from "User" where email = ${email}
  `;

  return {
    email,
    userId: row.id,
    context,
    page,
    request: context.request,
  };
}

async function seedChat({
  userId,
  texts,
}: {
  userId: string;
  texts: string[];
}): Promise<SeededChat> {
  const id = randomUUID();
  const secret = texts[0];
  const attachmentName = `attachment-${randomUUID()}.txt`;
  const messageIds = texts.map(() => randomUUID());
  const startedAt = Date.now() - texts.length * 60_000;

  await sql`
    insert into "Chat" (id, "createdAt", title, "userId", visibility)
    values (${id}, ${new Date(startedAt)}, ${'chat'}, ${userId}, 'private')
  `;

  for (const [index, text] of texts.entries()) {
    await sql`
      insert into "Message_v2" (id, "chatId", role, parts, attachments, "createdAt")
      values (
        ${messageIds[index]},
        ${id},
        'user',
        ${JSON.stringify([{ type: 'text', text }])}::json,
        ${JSON.stringify(
          index === 0
            ? [
                {
                  name: attachmentName,
                  url: 'https://example.com/attachment',
                  contentType: 'text/plain',
                },
              ]
            : [],
        )}::json,
        ${new Date(startedAt + index * 60_000)}
      )
    `;
  }

  return { id, secret, attachmentName, messageIds };
}

async function seedSuggestion(userId: string, suggestedText: string) {
  const documentId = randomUUID();
  const createdAt = new Date();

  await sql`
    insert into "Document" (id, "createdAt", title, content, "text", "userId")
    values (
      ${documentId},
      ${createdAt},
      ${'draft'},
      ${'document body'},
      'text',
      ${userId}
    )
  `;
  await sql`
    insert into "Suggestion" (
      id,
      "documentId",
      "documentCreatedAt",
      "originalText",
      "suggestedText",
      description,
      "isResolved",
      "userId",
      "createdAt"
    )
    values (
      ${randomUUID()},
      ${documentId},
      ${createdAt},
      ${'original'},
      ${suggestedText},
      ${'note'},
      false,
      ${userId},
      ${createdAt}
    )
  `;

  return { documentId, suggestedText };
}

async function actionIdsFromChatPage(page: Page, chatId: string) {
  const chunkUrls = new Set<string>();
  const onResponse = (response: { url: () => string }) => {
    const url = response.url();
    if (url.includes('/_next/static/chunks/') && url.includes('.js')) {
      chunkUrls.add(url.split('?')[0]);
    }
  };

  page.on('response', onResponse);
  await page.goto(`${baseURL}/chat/${chatId}`);
  await expect(page.getByText('attacker-visible-transcript')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const resourceUrls = await page.evaluate(() =>
    performance
      .getEntriesByType('resource')
      .map((entry) => entry.name)
      .filter(
        (url) => url.includes('/_next/static/chunks/') && url.includes('.js'),
      ),
  );
  for (const url of resourceUrls) {
    chunkUrls.add(url.split('?')[0]);
  }
  page.off('response', onResponse);

  const ids: Record<string, string> = {};
  for (const url of chunkUrls) {
    const source = await page.request
      .get(url)
      .then((response) => response.text());
    for (const match of source.matchAll(
      /__next_internal_action_entry_do_not_use__ (\[.*?\])/g,
    )) {
      const [entries] = JSON.parse(match[1]) as [Record<string, string>];
      for (const [id, name] of Object.entries(entries)) {
        ids[name] = id;
      }
    }
  }

  for (const name of [
    'updateChatVisibility',
    'deleteTrailingMessages',
    'getSuggestions',
  ]) {
    if (!ids[name]) {
      throw new Error(
        `Client bundle did not expose ${name}. Scanned ${chunkUrls.size} chunks. Found ${Object.keys(ids).join(', ') || 'no actions'}.`,
      );
    }
  }

  return ids;
}

async function postAction(
  request: APIRequestContext,
  actionId: string,
  args: unknown,
  pathname: string,
) {
  const { encodeReply } = await import(
    'next/dist/compiled/react-server-dom-webpack/client.edge.js'
  );
  const body = await encodeReply([args]);
  if (typeof body !== 'string') {
    throw new Error('Server action arguments did not encode to a string');
  }

  return request.post(`${baseURL}${pathname}`, {
    maxRedirects: 0,
    headers: {
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Next-Action': actionId,
      Origin: baseURL,
    },
    data: body,
  });
}

async function visibilityOf(chatId: string) {
  const [row] = await sql<{ visibility: string }[]>`
    select visibility from "Chat" where id = ${chatId}
  `;
  return row.visibility;
}

async function messageIds(chatId: string) {
  const rows = await sql<{ id: string }[]>`
    select id from "Message_v2"
    where "chatId" = ${chatId}
    order by "createdAt" asc
  `;
  return rows.map((row) => row.id);
}

async function expectPrivate(chat: SeededChat) {
  const response = await anonymous.get(`${baseURL}/chat/${chat.id}`);
  const body = await response.text();
  expect(response.status()).toBe(404);
  expect(body).not.toContain(chat.secret);
  expect(body).not.toContain(chat.attachmentName);
}
