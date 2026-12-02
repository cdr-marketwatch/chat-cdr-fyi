import { generateId } from 'ai';
import { getUnixTime } from 'date-fns';
import postgres from 'postgres';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
} from '@playwright/test';
import { generateUUID } from '@/lib/utils';

/**
 * Spec for the missing budget on paid model calls.
 *
 * These tests fail while chat generation is unbounded. They pass when a
 * request is refused with HTTP 429 before any language or image model call
 * and before any Chat, Message_v2, or Document write for that request.
 *
 * Budgets, counted per UTC day:
 * - MAX_CHAT_REQUESTS_PER_USER_PER_DAY model-invoking chat requests per user
 * - MAX_CHAT_REQUESTS_PER_IP_PER_DAY model-invoking chat requests per client IP
 * - MAX_USER_MESSAGE_CHARS characters of user text (sum of text parts)
 *
 * The client IP is the first address in the x-forwarded-for header on the
 * incoming request. Next.js preserves a client-supplied value and fills the
 * header from the socket only when it is absent.
 *
 * A request counts only when it is allowed to invoke a model. A rejected
 * request must not consume budget, must not call the title model, the chat
 * model, or a document/artifact model, and must not insert a chat, message,
 * or document.
 *
 * The same budgets apply to new chats (title model plus chat model),
 * follow-up messages (chat model only), chat-model-reasoning, and document
 * tools that run inside the chat stream (createDocument, updateDocument,
 * requestSuggestions, including text, code, sheet, and image handlers).
 *
 * The shipped test model emits a createDocument tool call only for the
 * Silicon Valley essay prompt, so this file drives that text-document path.
 * Code, sheet, and image handlers, updateDocument, and requestSuggestions
 * are not given separate HTTP cases; they are reached only from the tool
 * list inside the same chat POST.
 */

const MAX_CHAT_REQUESTS_PER_USER_PER_DAY = 3;
const MAX_CHAT_REQUESTS_PER_IP_PER_DAY = 5;
const MAX_USER_MESSAGE_CHARS = 4000;

const MODEL_MARKERS = [
  'Unknown ',
  'duh!',
  'rayleigh',
  'Epicenter',
  "You're welcome!",
  'This is a test title',
];

const sql = postgres(process.env.POSTGRES_URL as string, { max: 1 });

type ChatResult = {
  chatId: string;
  status: number;
  body: string;
};

function userMessage(text: string) {
  return {
    id: generateUUID(),
    role: 'user' as const,
    content: text,
    parts: [{ type: 'text' as const, text }],
  };
}

async function registerUser(
  browser: Browser,
  name: string,
): Promise<APIRequestContext> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const email = `rl-${name}-${getUnixTime(new Date())}@playwright.com`;
  const password = generateId(16);

  await page.goto('/register');
  await page.getByPlaceholder('user@acme.com').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign Up' }).click();
  await expect(page.getByTestId('toast')).toContainText(
    'Account created successfully!',
  );

  const storage = await context.storageState();
  await page.close();
  await context.close();

  const authed = await browser.newContext({ storageState: storage });
  userMeta.set(authed.request, { email, context: authed });
  return authed.request;
}

const userMeta = new WeakMap<
  APIRequestContext,
  { email: string; context: { close: () => Promise<void> } }
>();

function emailOf(request: APIRequestContext): string {
  const meta = userMeta.get(request);
  if (!meta) throw new Error('missing user metadata');
  return meta.email;
}

async function closeUser(request: APIRequestContext) {
  const meta = userMeta.get(request);
  if (!meta) return;
  await meta.context.close();
}

async function postChat(
  request: APIRequestContext,
  options: {
    chatId?: string;
    text: string;
    model?: string;
    ip: string;
    messages?: Array<ReturnType<typeof userMessage>>;
  },
): Promise<ChatResult> {
  const chatId = options.chatId ?? generateUUID();
  const messages = options.messages ?? [userMessage(options.text)];
  const response = await request.post('/api/chat', {
    headers: { 'x-forwarded-for': options.ip },
    timeout: 120_000,
    data: {
      id: chatId,
      messages,
      selectedChatModel: options.model ?? 'chat-model',
    },
  });
  const body = await response.text();
  return { chatId, status: response.status(), body };
}

function assertNoModelOutput(body: string) {
  for (const marker of MODEL_MARKERS) {
    expect(
      body,
      `rejected response leaked model output (${marker})`,
    ).not.toContain(marker);
  }
}

async function chatCount(chatId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from "Chat" where id = ${chatId}::uuid
  `;
  return row.count;
}

async function messageCount(chatId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from "Message_v2" where "chatId" = ${chatId}::uuid
  `;
  return row.count;
}

async function chatTitle(chatId: string): Promise<string | null> {
  const [row] = await sql<{ title: string }[]>`
    select title from "Chat" where id = ${chatId}::uuid
  `;
  return row?.title ?? null;
}

async function documentCount(email: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count
    from "Document" d
    join "User" u on u.id = d."userId"
    where u.email = ${email}
  `;
  return row.count;
}

async function assertRejected(result: ChatResult) {
  expect(
    result.status,
    `expected 429 before a model call, got ${result.status}: ${result.body.slice(0, 240)}`,
  ).toBe(429);
  assertNoModelOutput(result.body);
  expect(await chatCount(result.chatId)).toBe(0);
  expect(await messageCount(result.chatId)).toBe(0);
}

async function assertAllowed(result: ChatResult, marker: string) {
  expect(
    result.status,
    `expected the model to answer under budget, got ${result.status}: ${result.body.slice(0, 240)}`,
  ).toBe(200);
  expect(result.body).toContain(marker);
  expect(await chatTitle(result.chatId)).toBe('This is a test title');
  await expect
    .poll(async () => messageCount(result.chatId), { timeout: 10_000 })
    .toBeGreaterThan(0);
}

test.describe('model call budgets', () => {
  test.afterAll(async () => {
    await sql.end();
  });

  test('a message over the character budget is refused before any model call or write', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const user = await registerUser(browser, 'oversize');
    try {
      const text = 'x'.repeat(MAX_USER_MESSAGE_CHARS + 1);
      for (let i = 0; i < MAX_CHAT_REQUESTS_PER_USER_PER_DAY; i++) {
        const rejected = await postChat(user, {
          text,
          ip: '203.0.113.10',
        });
        await assertRejected(rejected);
      }
      expect(await documentCount(emailOf(user))).toBe(0);

      const allowed = await postChat(user, {
        text: 'Why is the sky blue?',
        ip: '203.0.113.10',
      });
      await assertAllowed(allowed, 'duh!');
    } finally {
      await closeUser(user);
    }
  });

  test('a user can make only the per-user budget of model calls, including the max-sized message and a follow-up', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const user = await registerUser(browser, 'userbudget');
    const ip = '203.0.113.11';
    try {
      const maxSized = await postChat(user, {
        text: 'y'.repeat(MAX_USER_MESSAGE_CHARS),
        ip,
      });
      await assertAllowed(maxSized, 'Unknown ');

      const second = await postChat(user, {
        text: 'Why is the sky blue?',
        ip,
      });
      await assertAllowed(second, 'duh!');

      const beforeFollowUp = await messageCount(second.chatId);
      const followUp = await postChat(user, {
        chatId: second.chatId,
        text: 'Thanks!',
        ip,
        messages: [userMessage('Thanks!')],
      });
      expect(followUp.status).toBe(200);
      expect(followUp.body).toContain('welcome!');
      await expect
        .poll(async () => messageCount(second.chatId), { timeout: 10_000 })
        .toBeGreaterThan(beforeFollowUp);

      const messagesAfterAllowedFollowUp = await messageCount(second.chatId);
      const overBudgetFollowUp = await postChat(user, {
        chatId: second.chatId,
        text: 'Why is grass green?',
        ip,
        messages: [userMessage('Why is grass green?')],
      });
      expect(
        overBudgetFollowUp.status,
        `follow-up over the user budget must be 429, got ${overBudgetFollowUp.status}: ${overBudgetFollowUp.body.slice(0, 240)}`,
      ).toBe(429);
      assertNoModelOutput(overBudgetFollowUp.body);
      expect(await messageCount(second.chatId)).toBe(
        messagesAfterAllowedFollowUp,
      );
      expect(await chatTitle(second.chatId)).toBe('This is a test title');
    } finally {
      await closeUser(user);
    }
  });

  test('parallel requests cannot pass the user budget by racing the check', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const user = await registerUser(browser, 'race');
    const ip = '203.0.113.12';
    try {
      const burst = await Promise.all(
        Array.from({ length: MAX_CHAT_REQUESTS_PER_USER_PER_DAY + 2 }, () =>
          postChat(user, { text: 'Why is the sky blue?', ip }),
        ),
      );

      const allowed = burst.filter(
        (result) => result.status === 200 && result.body.includes('duh!'),
      );
      const rejected = burst.filter((result) => result.status === 429);

      expect(allowed).toHaveLength(MAX_CHAT_REQUESTS_PER_USER_PER_DAY);
      expect(rejected).toHaveLength(2);
      for (const result of allowed) {
        expect(await chatTitle(result.chatId)).toBe('This is a test title');
      }
      for (const result of rejected) {
        assertNoModelOutput(result.body);
        expect(await chatCount(result.chatId)).toBe(0);
        expect(await messageCount(result.chatId)).toBe(0);
      }

      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count
        from "Chat" c
        join "User" u on u.id = c."userId"
        where u.email = ${emailOf(user)}
      `;
      expect(row.count).toBe(MAX_CHAT_REQUESTS_PER_USER_PER_DAY);
    } finally {
      await closeUser(user);
    }
  });

  test('one IP cannot exceed its budget by registering another account', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const first = await registerUser(browser, 'ip-a');
    const second = await registerUser(browser, 'ip-b');
    const ip = '203.0.113.13';
    try {
      for (let i = 0; i < MAX_CHAT_REQUESTS_PER_USER_PER_DAY; i++) {
        const result = await postChat(first, {
          text: 'Why is the sky blue?',
          ip,
        });
        await assertAllowed(result, 'duh!');
      }

      const remaining =
        MAX_CHAT_REQUESTS_PER_IP_PER_DAY - MAX_CHAT_REQUESTS_PER_USER_PER_DAY;
      for (let i = 0; i < remaining; i++) {
        const result = await postChat(second, {
          text: 'Why is grass green?',
          ip,
        });
        await assertAllowed(result, 'green');
      }

      const overIp = await postChat(second, {
        text: 'Why is the sky blue?',
        ip,
      });
      await assertRejected(overIp);

      const overUser = await postChat(first, {
        text: 'Why is the sky blue?',
        ip,
      });
      await assertRejected(overUser);
      const [row] = await sql<{ count: number }[]>`
        select count(*)::int as count
        from "Chat" c
        join "User" u on u.id = c."userId"
        where u.email = ${emailOf(second)}
      `;
      expect(row.count).toBe(remaining);
    } finally {
      await closeUser(first);
      await closeUser(second);
    }
  });

  test('reasoning-model requests draw on the same user budget', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const user = await registerUser(browser, 'reason');
    const ip = '203.0.113.14';
    try {
      for (let i = 0; i < MAX_CHAT_REQUESTS_PER_USER_PER_DAY; i++) {
        const result = await postChat(user, {
          text: 'Why is the sky blue?',
          model: 'chat-model-reasoning',
          ip,
        });
        await assertAllowed(result, 'rayleigh');
      }

      const over = await postChat(user, {
        text: 'Why is the sky blue?',
        model: 'chat-model-reasoning',
        ip,
      });
      await assertRejected(over);
    } finally {
      await closeUser(user);
    }
  });

  test('document generation draws on the same budget and a rejected request writes no document', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const user = await registerUser(browser, 'doc');
    const ip = '203.0.113.15';
    const essay = 'Help me write an essay about Silicon Valley';
    try {
      const created = await postChat(user, { text: essay, ip });
      await assertAllowed(created, 'Epicenter');
      await expect
        .poll(async () => documentCount(emailOf(user)), { timeout: 10_000 })
        .toBe(1);

      for (let i = 1; i < MAX_CHAT_REQUESTS_PER_USER_PER_DAY; i++) {
        const result = await postChat(user, {
          text: 'Why is the sky blue?',
          ip,
        });
        await assertAllowed(result, 'duh!');
      }

      const documentsBefore = await documentCount(emailOf(user));
      const rejected = await postChat(user, { text: essay, ip });
      await assertRejected(rejected);
      expect(await documentCount(emailOf(user))).toBe(documentsBefore);
    } finally {
      await closeUser(user);
    }
  });
});
