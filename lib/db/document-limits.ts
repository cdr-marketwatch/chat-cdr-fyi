// Sizes are UTF-8 byte lengths. Every save inserts a full row, so creates and
// new versions share one rate window and one storage quota per account.
export const DOCUMENT_CONTENT_MAX_BYTES = 256 * 1024;
export const DOCUMENT_TITLE_MAX_BYTES = 256 * 1024;
export const DOCUMENT_SAVES_PER_WINDOW = 20;
export const DOCUMENT_RATE_WINDOW_MS = 10_000;
export const DOCUMENT_STORAGE_QUOTA_BYTES = 1024 * 1024;

// JSON escaping can expand each character up to six bytes.
export const DOCUMENT_REQUEST_MAX_BYTES =
  6 * (DOCUMENT_CONTENT_MAX_BYTES + DOCUMENT_TITLE_MAX_BYTES) + 1024;

export type DocumentLimitReason =
  | 'content_too_large'
  | 'title_too_large'
  | 'rate_limited'
  | 'quota_exceeded';

export class DocumentLimitError extends Error {
  readonly reason: DocumentLimitReason;
  readonly status: 413 | 429;

  constructor(reason: DocumentLimitReason) {
    super(`Document save refused: ${reason}`);
    this.name = 'DocumentLimitError';
    this.reason = reason;
    this.status = reason === 'rate_limited' ? 429 : 413;
  }
}

export function byteLength(value: string | null | undefined): number {
  return value ? Buffer.byteLength(value, 'utf8') : 0;
}

export function assertDocumentSize({
  title,
  content,
}: {
  title: string;
  content: string | null;
}) {
  if (byteLength(content) > DOCUMENT_CONTENT_MAX_BYTES) {
    throw new DocumentLimitError('content_too_large');
  }

  if (byteLength(title) > DOCUMENT_TITLE_MAX_BYTES) {
    throw new DocumentLimitError('title_too_large');
  }
}
