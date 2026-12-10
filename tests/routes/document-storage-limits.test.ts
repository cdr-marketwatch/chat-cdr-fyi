import postgres from 'postgres';
import { generateUUID } from '@/lib/utils';
import { createAuthenticatedContext, type UserContext } from '../auth-helper';
import { expect, test } from '../fixtures';
import {
  DOCUMENT_CONTENT_MAX_BYTES,
  DOCUMENT_KINDS,
  DOCUMENT_RATE_WINDOW_MS,
  DOCUMENT_SAVES_PER_WINDOW,
  DOCUMENT_STORAGE_QUOTA_BYTES,
  DOCUMENT_TITLE_MAX_BYTES,
} from './document-storage-limits';

const sql = postgres(process.env.POSTGRES_URL ?? '', {
  max: 1,
  idle_timeout: 1,
});

test.afterAll(async () => {
  await sql.end({ timeout: 1 });
});

async function storedContentBytes(id: string): Promise<number> {
  const rows = await sql<{ bytes: number }[]>`
    select coalesce(sum(octet_length("content")), 0)::int as bytes
    from "Document"
    where id = ${id}::uuid
  `;
  return rows[0]?.bytes ?? 0;
}

async function saveDocument(
  user: UserContext,
  id: string,
  content: string,
  title = 'Notes',
  kind: (typeof DOCUMENT_KINDS)[number] = 'text',
) {
  return user.request.post(`/api/document?id=${id}`, {
    data: { content, title, kind },
  });
}

async function openAccount(
  browser: Parameters<typeof createAuthenticatedContext>[0]['browser'],
  name: string,
) {
  return createAuthenticatedContext({ browser, name });
}

test.describe('document storage limits', () => {
  test.describe.configure({ timeout: 120_000 });

  test('stores a document at the content byte limit', async ({ browser }) => {
    const user = await openAccount(browser, 'cap-ok');
    try {
      const id = generateUUID();
      const content = 'a'.repeat(DOCUMENT_CONTENT_MAX_BYTES);
      const response = await saveDocument(user, id, content);
      expect(response.status()).toBe(200);
      expect(await storedContentBytes(id)).toBe(DOCUMENT_CONTENT_MAX_BYTES);
    } finally {
      await user.context.close();
    }
  });

  test('rejects content one byte over the limit and does not insert it', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'cap-over');
    try {
      const id = generateUUID();
      const content = 'a'.repeat(DOCUMENT_CONTENT_MAX_BYTES + 1);
      const response = await saveDocument(user, id, content);
      expect(response.status()).toBe(413);
      expect(await storedContentBytes(id)).toBe(0);
    } finally {
      await user.context.close();
    }
  });

  test('rejects a multi-megabyte document and does not insert it', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'cap-mb');
    try {
      const id = generateUUID();
      const content = 'b'.repeat(2 * 1024 * 1024);
      const response = await saveDocument(user, id, content);
      expect(response.status()).toBe(413);
      expect(await storedContentBytes(id)).toBe(0);
    } finally {
      await user.context.close();
    }
  });

  test('counts UTF-8 bytes, so a short string of wide characters is still capped', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'cap-utf8');
    try {
      const id = generateUUID();
      const emoji = '😀';
      const emojiBytes = Buffer.byteLength(emoji);
      const count = Math.floor(DOCUMENT_CONTENT_MAX_BYTES / emojiBytes) + 1;
      const content = emoji.repeat(count);
      expect(content.length).toBeLessThan(DOCUMENT_CONTENT_MAX_BYTES);
      expect(Buffer.byteLength(content)).toBeGreaterThan(
        DOCUMENT_CONTENT_MAX_BYTES,
      );

      const response = await saveDocument(user, id, content);
      expect(response.status()).toBe(413);
      expect(await storedContentBytes(id)).toBe(0);
    } finally {
      await user.context.close();
    }
  });

  test('rejects an oversized title and does not insert the row', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'title-over');
    try {
      const id = generateUUID();
      const title = 't'.repeat(DOCUMENT_TITLE_MAX_BYTES + 1);
      const response = await saveDocument(user, id, 'small', title);
      expect(response.status()).toBe(413);
      expect(await storedContentBytes(id)).toBe(0);
    } finally {
      await user.context.close();
    }
  });

  test('rejects an oversized new version and keeps only the prior row', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'ver-over');
    try {
      const id = generateUUID();
      const created = await saveDocument(user, id, 'first');
      expect(created.status()).toBe(200);

      const updated = await saveDocument(
        user,
        id,
        'c'.repeat(DOCUMENT_CONTENT_MAX_BYTES + 1),
      );
      expect(updated.status()).toBe(413);
      expect(await storedContentBytes(id)).toBe(Buffer.byteLength('first'));
    } finally {
      await user.context.close();
    }
  });

  test('rejects oversized content for every document kind', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'kinds');
    try {
      const content = 'd'.repeat(DOCUMENT_CONTENT_MAX_BYTES + 1);
      for (const kind of DOCUMENT_KINDS) {
        const id = generateUUID();
        const response = await saveDocument(user, id, content, 'Notes', kind);
        expect(response.status()).toBe(413);
        expect(await storedContentBytes(id)).toBe(0);
      }
    } finally {
      await user.context.close();
    }
  });

  test('rate-limits new documents per account and does not insert the refused save', async ({
    browser,
  }) => {
    test.setTimeout(DOCUMENT_RATE_WINDOW_MS + 60_000);
    const user = await openAccount(browser, 'rate-new');
    const other = await openAccount(browser, 'rate-other');
    try {
      await user.request.get('/api/document');

      for (let i = 0; i < DOCUMENT_SAVES_PER_WINDOW; i++) {
        const response = await saveDocument(user, generateUUID(), 'ok');
        expect(response.status()).toBe(200);
      }

      const refusedId = generateUUID();
      const refused = await saveDocument(user, refusedId, 'refused');
      expect(refused.status()).toBe(429);
      expect(await storedContentBytes(refusedId)).toBe(0);

      const otherId = generateUUID();
      const otherSave = await saveDocument(other, otherId, 'still-ok');
      expect(otherSave.status()).toBe(200);
      expect(await storedContentBytes(otherId)).toBe(
        Buffer.byteLength('still-ok'),
      );
    } finally {
      await user.context.close();
      await other.context.close();
    }
  });

  test('rate-limits new versions per account and does not insert the refused version', async ({
    browser,
  }) => {
    test.setTimeout(DOCUMENT_RATE_WINDOW_MS + 60_000);
    const user = await openAccount(browser, 'rate-ver');
    try {
      const id = generateUUID();
      await user.request.get('/api/document');

      for (let i = 0; i < DOCUMENT_SAVES_PER_WINDOW; i++) {
        const response = await saveDocument(user, id, `v${i}`);
        expect(response.status()).toBe(200);
      }

      const before = await storedContentBytes(id);
      const refused = await saveDocument(user, id, 'refused-version');
      expect(refused.status()).toBe(429);
      expect(await storedContentBytes(id)).toBe(before);
    } finally {
      await user.context.close();
    }
  });

  test('stops inserting once an account passes its storage quota', async ({
    browser,
  }) => {
    const user = await openAccount(browser, 'quota');
    const other = await openAccount(browser, 'quota-other');
    try {
      const chunk = 'q'.repeat(200 * 1024);
      const chunkBytes = Buffer.byteLength(chunk);
      const allowed = Math.floor(DOCUMENT_STORAGE_QUOTA_BYTES / chunkBytes);
      expect(allowed).toBeGreaterThan(0);
      expect((allowed + 1) * chunkBytes).toBeGreaterThan(
        DOCUMENT_STORAGE_QUOTA_BYTES,
      );

      const ids: Array<string> = [];
      for (let i = 0; i < allowed; i++) {
        const id = generateUUID();
        ids.push(id);
        const response = await saveDocument(user, id, chunk);
        expect(response.status()).toBe(200);
        expect(await storedContentBytes(id)).toBe(chunkBytes);
      }

      const refusedId = generateUUID();
      const refused = await saveDocument(user, refusedId, chunk);
      expect(refused.status()).toBe(413);
      expect(await storedContentBytes(refusedId)).toBe(0);

      const versionId = ids[0];
      const beforeVersion = await storedContentBytes(versionId);
      const extraVersion = await saveDocument(user, versionId, chunk);
      expect(extraVersion.status()).toBe(413);
      expect(await storedContentBytes(versionId)).toBe(beforeVersion);

      const otherId = generateUUID();
      const otherSave = await saveDocument(other, otherId, 'other-user');
      expect(otherSave.status()).toBe(200);
      expect(await storedContentBytes(otherId)).toBe(
        Buffer.byteLength('other-user'),
      );
    } finally {
      await user.context.close();
      await other.context.close();
    }
  });
});
