/**
 * Limits the document save path must enforce.
 * Sizes are UTF-8 byte lengths. Creates and new versions share one quota
 * and one rate window per account, because each save inserts a full row.
 */
export const DOCUMENT_CONTENT_MAX_BYTES = 256 * 1024;
export const DOCUMENT_TITLE_MAX_BYTES = 256 * 1024;
export const DOCUMENT_SAVES_PER_WINDOW = 20;
export const DOCUMENT_RATE_WINDOW_MS = 10_000;
export const DOCUMENT_STORAGE_QUOTA_BYTES = 1024 * 1024;

export const DOCUMENT_KINDS = ['text', 'code', 'image', 'sheet'] as const;
