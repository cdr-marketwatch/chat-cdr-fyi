/**
 * Artifact create and update both call createDocumentHandler, which inserts
 * the title and content it is given. This runs that function against the
 * application database.
 *
 * PLAYWRIGHT=True node --env-file=.env.local --conditions=react-server --import tsx tests/routes/document-handler-storage-limits.check.ts
 */
import assert from 'node:assert/strict';
import { config } from 'dotenv';
import postgres from 'postgres';
import type { DataStreamWriter } from 'ai';
import type { Session } from 'next-auth';
import type { Document } from '@/lib/db/schema';
import { generateUUID } from '@/lib/utils';
import {
  DOCUMENT_CONTENT_MAX_BYTES,
  DOCUMENT_TITLE_MAX_BYTES,
} from './document-storage-limits';

config({ path: '.env.local' });

const dataStream = { writeData() {} } as unknown as DataStreamWriter;

async function expectNotStored(
  storedBytes: (id: string) => Promise<number>,
  id: string,
  run: () => Promise<unknown>,
) {
  try {
    await run();
  } catch {
    // A refusal may throw. A row left behind is still a failure.
  }
  assert.equal(await storedBytes(id), 0);
}

async function main() {
  const { createDocumentHandler } = await import('@/lib/artifacts/server');
  const { createUser, getUser } = await import('@/lib/db/queries');
  const sql = postgres(process.env.POSTGRES_URL ?? '', { max: 1 });

  async function storedBytes(id: string): Promise<number> {
    const rows = await sql<{ bytes: number }[]>`
      select coalesce(sum(octet_length("content")), 0)::int as bytes
      from "Document"
      where id = ${id}::uuid
    `;
    return rows[0]?.bytes ?? 0;
  }

  try {
    const email = `handler-${generateUUID()}@example.com`;
    await createUser(email, 'placeholder-password');
    const [account] = await getUser(email);
    assert.ok(account?.id);

    const session = { user: { id: account.id } } as Session;
    const handler = createDocumentHandler({
      kind: 'text',
      onCreateDocument: async () => 'x'.repeat(DOCUMENT_CONTENT_MAX_BYTES + 1),
      onUpdateDocument: async () => 'y'.repeat(DOCUMENT_CONTENT_MAX_BYTES + 1),
    });

    const createdId = generateUUID();
    await expectNotStored(storedBytes, createdId, () =>
      handler.onCreateDocument({
        id: createdId,
        title: 'notes',
        dataStream,
        session,
      }),
    );

    const titled = createDocumentHandler({
      kind: 'text',
      onCreateDocument: async () => 'small',
      onUpdateDocument: async () => 'small',
    });
    const titledId = generateUUID();
    await expectNotStored(storedBytes, titledId, () =>
      titled.onCreateDocument({
        id: titledId,
        title: 't'.repeat(DOCUMENT_TITLE_MAX_BYTES + 1),
        dataStream,
        session,
      }),
    );

    const updatedId = generateUUID();
    const existing = {
      id: updatedId,
      title: 'notes',
      kind: 'text',
      content: 'prior',
      userId: account.id,
      createdAt: new Date(),
    } as Document;
    await expectNotStored(storedBytes, updatedId, () =>
      handler.onUpdateDocument({
        document: existing,
        description: 'expand',
        dataStream,
        session,
      }),
    );
  } finally {
    await sql.end({ timeout: 1 });
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
