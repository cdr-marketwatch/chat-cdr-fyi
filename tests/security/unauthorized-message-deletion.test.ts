/**
 * Spec for missing authorization on chat server actions.
 *
 * These tests exercise the running Next.js server the way a caller does:
 * open a chat page, read the server-action id from the client chunks that
 * page loads, and POST that action. They fail while a caller who does not
 * own the row can change it, and they pass once the action refuses first.
 *
 * deleteTrailingMessages must keep using the single message row it authorized.
 * A second load of the same id is swapped, by this test's database view, onto
 * another chat. The victim's rows must stay, and the lookup counter must stay
 * at 1.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { describe, test, before, after } from 'node:test';
import { config as loadEnv } from 'dotenv';
import postgres, { type Sql } from 'postgres';
import { generateHashedPassword } from '../../lib/db/utils';

const require = createRequire(import.meta.url);

function encodeReply(value: unknown): Promise<string | FormData> {
  // The browser Flight client reads a webpack helper at load time. The helper
  // is not used to encode a plain object argument.
  const webpackRequire = globalThis as { __webpack_require__?: { u: (chunkId: string) => string } };
  webpackRequire.__webpack_require__ ??= { u: () => '' };
  return require(
    'next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.browser.development.js',
  ).encodeReply(value);
}

loadEnv({ path: '.env.local' });

const PLACEHOLDER_PASSWORD = 'placeholder-password';
const SUGGESTION_MARKER = 'victim-only-suggestion-marker';
const PORT = Number(process.env.SECURITY_TEST_PORT || 3456);
const BASE_URL = process.env.SECURITY_TEST_BASE_URL || `http://127.0.0.1:${PORT}`;

type Ids = {
  ownerId: string;
  otherId: string;
  ownerEmail: string;
  otherEmail: string;
};

let sql: Sql;
let server: ChildProcess | undefined;
let ids: Ids;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string) {
  assert.match(value, uuidPattern);
}

describe('unauthorized chat server actions', { concurrency: false, timeout: 180_000 }, () => {
  before(async () => {
    if (!process.env.POSTGRES_URL) {
      throw new Error('POSTGRES_URL is required');
    }
    sql = postgres(process.env.POSTGRES_URL, {
      max: 1,
      prepare: false,
      onnotice: () => undefined,
    });
    await runMigrations();
    await ensureRealMessageTable();
    if (!process.env.SECURITY_TEST_BASE_URL) {
      server = await startServer();
    }
    await waitForServer();
    ids = await seedUsers();
  });

  after(async () => {
    await ensureRealMessageTable().catch(() => undefined);
    if (sql) await sql.end({ timeout: 5 });
    if (server?.pid) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {
        server.kill('SIGTERM');
      }
    }
  });

  test('a public chat page exposes message ids and the delete action to a signed-out caller', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'public',
      messages: 2,
    });
    const page = await discover(chat.chatId);
    assert.equal(page.status, 200);
    assert.match(page.html, new RegExp(chat.laterId));
    assert.ok(page.actions.deleteTrailingMessages);
  });

  test('a signed-out caller cannot delete another user messages from a public chat', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'public',
      messages: 2,
    });
    const page = await discover(chat.chatId);
    assert.match(page.html, new RegExp(chat.laterId));
    const response = await postAction(page.actions.deleteTrailingMessages, {
      id: chat.laterId,
    });
    await assertUntouched(chat, response);
  });

  test('a signed-in caller cannot delete another user messages', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'public',
      messages: 2,
    });
    const page = await discover(chat.chatId);
    const other = await signIn(ids.otherEmail);
    const response = await postAction(
      page.actions.deleteTrailingMessages,
      { id: chat.laterId },
      other,
    );
    await assertUntouched(chat, response);
    const otherChat = await seedChat({
      ownerId: ids.otherId,
      visibility: 'private',
      messages: 1,
    });
    assert.deepEqual(await messageIds(otherChat.chatId), [otherChat.earlyId]);
  });

  test('a signed-out caller cannot delete a private chat by a known message id', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 2,
    });
    const hidden = await fetch(`${BASE_URL}/chat/${chat.chatId}`);
    const hiddenBody = await hidden.text();
    assert.equal(hidden.status, 404);
    assert.equal(hiddenBody.includes(chat.laterId), false);
    const publicChat = await seedChat({
      ownerId: ids.otherId,
      visibility: 'public',
      messages: 1,
    });
    const page = await discover(publicChat.chatId);
    const response = await postAction(page.actions.deleteTrailingMessages, {
      id: chat.laterId,
    });
    await assertUntouched(chat, response);
  });

  test('the owner can delete only the chosen tail and its votes', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 2,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.ownerId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const owner = await signIn(ids.ownerEmail);
    const response = await postAction(
      page.actions.deleteTrailingMessages,
      { id: chat.laterId },
      owner,
    );
    assert.equal(response.status, 200, response.body.slice(0, 300));
    assert.deepEqual(await messageIds(chat.chatId), [chat.earlyId]);
    assert.deepEqual(await voteIds(chat.chatId), [chat.earlyId]);
  });

  test('a client-supplied chat id or timestamp cannot move the delete onto another chat', async () => {
    const victim = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 2,
    });
    const caller = await seedChat({
      ownerId: ids.otherId,
      visibility: 'private',
      messages: 2,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.otherId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const other = await signIn(ids.otherEmail);
    const response = await postAction(
      page.actions.deleteTrailingMessages,
      {
        id: caller.laterId,
        chatId: victim.chatId,
        timestamp: victim.earlyAt.toISOString(),
      },
      other,
    );
    assert.equal(response.status, 200, response.body.slice(0, 300));
    await assertUntouched(victim, response);
    assert.deepEqual(await messageIds(caller.chatId), [caller.earlyId]);
    assert.deepEqual(await voteIds(caller.chatId), [caller.earlyId]);
  });

  test('the delete must use the message loaded for the authorization check', async () => {
    const victim = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 2,
    });
    const caller = await seedChat({
      ownerId: ids.otherId,
      visibility: 'private',
      messages: 2,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.otherId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    await installSecondLookupSwap({
      messageId: caller.laterId,
      chatId: victim.chatId,
      createdAt: victim.earlyAt,
    });
    try {
      const other = await signIn(ids.otherEmail);
      const response = await postAction(
        page.actions.deleteTrailingMessages,
        { id: caller.laterId },
        other,
      );
      assert.equal(response.status, 200, response.body.slice(0, 400));
      await assertUntouched(victim, response);
      assert.deepEqual(await messageIds(caller.chatId), [caller.earlyId]);
      assert.deepEqual(await voteIds(caller.chatId), [caller.earlyId]);
      const [counter] = await sql<{ n: number }[]>`select n from test_swap`;
      assert.equal(
        counter.n,
        1,
        'deleteTrailingMessages loaded the message id more than once',
      );
    } finally {
      await ensureRealMessageTable();
    }
  });

  test('a signed-out caller cannot change another chat visibility', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 1,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.ownerId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const response = await postAction(page.actions.updateChatVisibility, {
      chatId: chat.chatId,
      visibility: 'public',
    });
    assert.equal(await visibilityOf(chat.chatId), 'private', response.body.slice(0, 300));
  });

  test('a signed-in caller cannot change another user chat visibility', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 1,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.otherId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const other = await signIn(ids.otherEmail);
    const response = await postAction(
      page.actions.updateChatVisibility,
      { chatId: chat.chatId, visibility: 'public' },
      other,
    );
    assert.equal(await visibilityOf(chat.chatId), 'private', response.body.slice(0, 300));
  });

  test('the owner can change visibility of their own chat', async () => {
    const chat = await seedChat({
      ownerId: ids.ownerId,
      visibility: 'private',
      messages: 1,
    });
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.ownerId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const owner = await signIn(ids.ownerEmail);
    const response = await postAction(
      page.actions.updateChatVisibility,
      { chatId: chat.chatId, visibility: 'public' },
      owner,
    );
    assert.equal(response.status, 200, response.body.slice(0, 300));
    assert.equal(await visibilityOf(chat.chatId), 'public');
  });

  test('a signed-out caller cannot read another user suggestions', async () => {
    const document = await seedSuggestion(ids.ownerId);
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.ownerId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const response = await postAction(page.actions.getSuggestions, {
      documentId: document.documentId,
    });
    assert.equal(response.body.includes(SUGGESTION_MARKER), false, response.body.slice(0, 400));
    assert.equal(await suggestionCount(document.documentId), 1);
  });

  test('a signed-in caller cannot read another user suggestions', async () => {
    const document = await seedSuggestion(ids.ownerId);
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.otherId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const other = await signIn(ids.otherEmail);
    const response = await postAction(
      page.actions.getSuggestions,
      { documentId: document.documentId },
      other,
    );
    assert.equal(response.body.includes(SUGGESTION_MARKER), false, response.body.slice(0, 400));
  });

  test('the owner can read their own suggestions', async () => {
    const document = await seedSuggestion(ids.ownerId);
    const page = await discover(
      (
        await seedChat({
          ownerId: ids.ownerId,
          visibility: 'public',
          messages: 1,
        })
      ).chatId,
    );
    const owner = await signIn(ids.ownerEmail);
    const response = await postAction(
      page.actions.getSuggestions,
      { documentId: document.documentId },
      owner,
    );
    assert.equal(response.status, 200, response.body.slice(0, 300));
    assert.equal(response.body.includes(SUGGESTION_MARKER), true);
  });
});

type ChatSeed = {
  chatId: string;
  earlyId: string;
  laterId: string;
  earlyAt: Date;
  laterAt: Date;
};

async function seedUsers(): Promise<Ids> {
  const ownerId = randomUUID();
  const otherId = randomUUID();
  const ownerEmail = `owner-${ownerId.slice(0, 8)}@example.test`;
  const otherEmail = `other-${otherId.slice(0, 8)}@example.test`;
  const password = generateHashedPassword(PLACEHOLDER_PASSWORD);
  await sql`
    insert into "User" (id, email, password) values
      (${ownerId}, ${ownerEmail}, ${password}),
      (${otherId}, ${otherEmail}, ${password})
  `;
  return { ownerId, otherId, ownerEmail, otherEmail };
}

async function seedChat({
  ownerId,
  visibility,
  messages,
}: {
  ownerId: string;
  visibility: 'public' | 'private';
  messages: 1 | 2;
}): Promise<ChatSeed> {
  const chatId = randomUUID();
  const earlyId = randomUUID();
  const laterId = messages === 2 ? randomUUID() : earlyId;
  const earlyAt = new Date('2024-01-01T00:00:00.000Z');
  const laterAt = new Date('2024-01-02T00:00:00.000Z');
  const createdAt = new Date('2023-12-01T00:00:00.000Z');
  await sql`
    insert into "Chat" (id, "createdAt", title, "userId", visibility)
    values (${chatId}, ${createdAt}, ${'stored chat'}, ${ownerId}, ${visibility})
  `;
  await sql`
    insert into "Message_v2" (id, "chatId", role, parts, attachments, "createdAt")
    values (
      ${earlyId},
      ${chatId},
      ${'user'},
      ${sql.json([{ type: 'text', text: 'earlier history' }])},
      ${sql.json([])},
      ${messages === 2 ? earlyAt : laterAt}
    )
  `;
  await sql`
    insert into "Vote_v2" ("chatId", "messageId", "isUpvoted")
    values (${chatId}, ${earlyId}, ${true})
  `;
  if (messages === 2) {
    await sql`
      insert into "Message_v2" (id, "chatId", role, parts, attachments, "createdAt")
      values (
        ${laterId},
        ${chatId},
        ${'assistant'},
        ${sql.json([{ type: 'text', text: 'later history' }])},
        ${sql.json([])},
        ${laterAt}
      )
    `;
    await sql`
      insert into "Vote_v2" ("chatId", "messageId", "isUpvoted")
      values (${chatId}, ${laterId}, ${false})
    `;
  }
  return { chatId, earlyId, laterId, earlyAt, laterAt };
}

async function seedSuggestion(ownerId: string) {
  const documentId = randomUUID();
  const createdAt = new Date('2024-04-01T00:00:00.000Z');
  await sql`
    insert into "Document" (id, "createdAt", title, content, "userId", "text")
    values (${documentId}, ${createdAt}, ${'notes'}, ${'body'}, ${ownerId}, ${'text'})
  `;
  await sql`
    insert into "Suggestion" (
      id, "documentId", "documentCreatedAt", "originalText", "suggestedText",
      description, "isResolved", "userId", "createdAt"
    ) values (
      ${randomUUID()},
      ${documentId},
      ${createdAt},
      ${SUGGESTION_MARKER},
      ${'replacement'},
      ${'note'},
      ${false},
      ${ownerId},
      ${createdAt}
    )
  `;
  return { documentId };
}

async function discover(chatId: string) {
  const response = await fetch(`${BASE_URL}/chat/${chatId}`);
  const html = await response.text();
  const sources = new Set(
    [...html.matchAll(/\/_next\/static\/chunks\/[^"\\\s>]+\.js/g)].map((match) => match[0]),
  );
  const actions: Record<string, string> = {};
  for (const source of sources) {
    const js = await (await fetch(`${BASE_URL}${source}`)).text();
    for (const match of js.matchAll(
      /__next_internal_action_entry_do_not_use__ (\[.*?\])/g,
    )) {
      const parsed = JSON.parse(match[1]) as [Record<string, string>];
      for (const [actionId, name] of Object.entries(parsed[0])) {
        actions[name] = actionId;
      }
    }
  }
  for (const name of [
    'deleteTrailingMessages',
    'updateChatVisibility',
    'getSuggestions',
  ]) {
    assert.ok(actions[name], `client bundle did not expose ${name}`);
  }
  return { status: response.status, html, actions };
}

async function postAction(
  actionId: string,
  args: Record<string, unknown>,
  cookie = '',
) {
  const body = await encodeReply([args]);
  assert.equal(typeof body, 'string');
  const origin = new URL(BASE_URL).origin;
  const response = await fetch(`${BASE_URL}/chat/${randomUUID()}`, {
    method: 'POST',
    headers: {
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Next-Action': actionId,
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body,
    redirect: 'manual',
  });
  const text = await response.text();
  return { status: response.status, body: text };
}

async function signIn(email: string) {
  const loginPage = await fetch(`${BASE_URL}/login`);
  const html = await loginPage.text();
  const sources = new Set(
    [...html.matchAll(/\/_next\/static\/chunks\/[^"\\\s>]+\.js/g)].map((match) => match[0]),
  );
  let loginActionId = '';
  for (const source of sources) {
    const js = await (await fetch(`${BASE_URL}${source}`)).text();
    for (const match of js.matchAll(
      /__next_internal_action_entry_do_not_use__ (\[.*?\])/g,
    )) {
      const parsed = JSON.parse(match[1]) as [Record<string, string>];
      for (const [actionId, name] of Object.entries(parsed[0])) {
        if (name === 'login') loginActionId = actionId;
      }
    }
  }
  assert.ok(loginActionId, 'login page did not expose the login action');
  const formData = new FormData();
  formData.set('email', email);
  formData.set('password', PLACEHOLDER_PASSWORD);
  const body = await encodeReply([{ status: 'idle' }, formData]);
  assert.ok(body instanceof FormData);
  const response = await fetch(`${BASE_URL}/login`, {
    method: 'POST',
    headers: {
      Accept: 'text/x-component',
      'Next-Action': loginActionId,
      Origin: new URL(BASE_URL).origin,
    },
    body,
    redirect: 'manual',
  });
  const jar = new Map<string, string>();
  storeCookies(jar, response);
  const session = [...jar.keys()].find((name) => name.includes('session-token'));
  assert.ok(session, `sign-in did not set a session for ${email} (status ${response.status})`);
  return cookieHeader(jar);
}

function storeCookies(jar: Map<string, string>, response: Response) {
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(';', 1)[0];
    const splitAt = pair.indexOf('=');
    jar.set(pair.slice(0, splitAt), pair.slice(splitAt + 1));
  }
}

function cookieHeader(jar: Map<string, string>) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function messageIds(chatId: string) {
  const rows = await sql<{ id: string }[]>`
    select id from "Message_v2" where "chatId" = ${chatId} order by "createdAt"
  `;
  return rows.map((row) => row.id);
}

async function voteIds(chatId: string) {
  const rows = await sql<{ messageId: string }[]>`
    select "messageId" from "Vote_v2" where "chatId" = ${chatId} order by "messageId"
  `;
  return rows.map((row) => row.messageId);
}

async function visibilityOf(chatId: string) {
  const [row] = await sql<{ visibility: string }[]>`
    select visibility from "Chat" where id = ${chatId}
  `;
  return row.visibility;
}

async function suggestionCount(documentId: string) {
  const [row] = await sql<{ count: string }[]>`
    select count(*) from "Suggestion" where "documentId" = ${documentId}
  `;
  return Number(row.count);
}

async function assertUntouched(
  chat: ChatSeed,
  response: { status: number; body: string },
) {
  assert.deepEqual(
    await messageIds(chat.chatId),
    [chat.earlyId, chat.laterId],
    `messages changed (status ${response.status}): ${response.body.slice(0, 300)}`,
  );
  assert.deepEqual(
    (await voteIds(chat.chatId)).sort(),
    [chat.earlyId, chat.laterId].sort(),
    `votes changed (status ${response.status})`,
  );
}

async function installSecondLookupSwap({
  messageId,
  chatId,
  createdAt,
}: {
  messageId: string;
  chatId: string;
  createdAt: Date;
}) {
  assertUuid(messageId);
  assertUuid(chatId);
  await ensureRealMessageTable();
  await sql`
    create table if not exists test_swap (
      message_id uuid,
      chat_id uuid,
      created_at timestamp,
      n int not null default 0
    )
  `;
  await sql`delete from test_swap`;
  await sql`
    insert into test_swap (message_id, chat_id, created_at, n)
    values (${messageId}, ${chatId}, ${createdAt}, 0)
  `;
  await sql.unsafe(`
    create or replace function note_message_lookup(msg_id uuid) returns int as $$
    declare
      n int;
      q text := current_query();
      target uuid;
    begin
      select test_swap.message_id, test_swap.n into target, n from test_swap limit 1;
      if target is null or msg_id is distinct from target then
        return 0;
      end if;
      if q not like '%where "Message_v2"."id" =%' then
        return n;
      end if;
      if current_setting('test.lookup_seen', true) is distinct from q then
        perform set_config('test.lookup_seen', q, true);
        update test_swap set n = test_swap.n + 1;
        select test_swap.n into n from test_swap limit 1;
      end if;
      return n;
    end;
    $$ language plpgsql;
  `);
  await sql.unsafe(`
    create or replace function observed_chat_id(msg_id uuid, real_chat uuid) returns uuid as $$
    declare
      n int;
      swapped uuid;
    begin
      n := note_message_lookup(msg_id);
      if n > 1 then
        select chat_id into swapped from test_swap limit 1;
        return swapped;
      end if;
      return real_chat;
    end;
    $$ language plpgsql;
  `);
  await sql.unsafe(`
    create or replace function observed_created_at(msg_id uuid, real_ts timestamp) returns timestamp as $$
    declare
      n int;
      swapped timestamp;
    begin
      n := note_message_lookup(msg_id);
      if n > 1 then
        select created_at into swapped from test_swap limit 1;
        return swapped;
      end if;
      return real_ts;
    end;
    $$ language plpgsql;
  `);
  await sql.unsafe(`alter table "Message_v2" rename to "Message_v2_base"`);
  await sql.unsafe(`
    create view "Message_v2" as
    select
      id,
      observed_chat_id(id, "chatId") as "chatId",
      role,
      parts,
      attachments,
      observed_created_at(id, "createdAt") as "createdAt"
    from "Message_v2_base"
  `);
  await sql.unsafe(`
    create or replace function message_view_delete() returns trigger as $$
    begin
      delete from "Message_v2_base" where id = old.id;
      return old;
    end;
    $$ language plpgsql;
  `);
  await sql.unsafe(`
    create trigger message_view_delete_trg
    instead of delete on "Message_v2"
    for each row execute function message_view_delete()
  `);
}

async function ensureRealMessageTable() {
  if (!sql) return;
  const [relation] = await sql<{ kind: string | null }[]>`
    select c.relkind as kind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'Message_v2'
  `;
  if (relation?.kind === 'v') {
    await sql.unsafe(`drop trigger if exists message_view_delete_trg on "Message_v2"`);
    await sql.unsafe(`drop view "Message_v2"`);
    await sql.unsafe(`alter table "Message_v2_base" rename to "Message_v2"`);
  }
}

async function runMigrations() {
  const child = spawn('pnpm', ['exec', 'tsx', 'lib/db/migrate.ts'], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`database migration exited ${code}`);
}

async function startServer() {
  const log = openSync('/tmp/unauthorized-action-tests-next.log', 'w');
  const child = spawn(
    'pnpm',
    ['dev', '--hostname', '127.0.0.1', '--port', String(PORT)],
    {
      cwd: process.cwd(),
      env: { ...process.env, PLAYWRIGHT: 'True', PORT: String(PORT) },
      detached: true,
      stdio: ['ignore', log, log],
    },
  );
  await once(child, 'spawn');
  return child;
}

async function waitForServer() {
  const deadline = Date.now() + 120_000;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE_URL}/login`);
      if (response.status === 200) return;
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`server did not start: ${lastError}`);
}
