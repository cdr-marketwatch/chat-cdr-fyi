/**
 * Spec for the chat attachment upload.
 *
 * These tests call the real POST handler and the real @vercel/blob 0.24.1
 * client. Only the Blob HTTP service is local. That stand-in follows the
 * service contract shipped with this client:
 *
 * - content type is the x-content-type header when the client sends one,
 *   otherwise it is taken from the pathname extension. .txt is text/plain
 *   (vercel/storage test/next/test/@vercel/blob/index.test.ts at 37d84ef,
 *   the commit that released 0.24.1, and the 2024-10-01 SDK docs). The same
 *   rule maps .html to text/html and .svg to image/svg+xml. The package's
 *   own example uploads page.html without a contentType
 *   (test/next/src/app/vercel/blob/script.mts webpageExample at 37d84ef).
 * - addRandomSuffix defaults to true when x-add-random-suffix is omitted
 *   (create-folder-Oa5wYhFM.d.ts @defaultvalue, and the 2024-10-01 SDK docs).
 *   The suffix is inserted before the extension, so .html stays .html.
 *   The pathname field in the JSON stays the requested pathname; the url
 *   includes the suffix (1.0.0 changelog: suffixes were not yet copied into
 *   the pathname field; the 0.24.1 integration test expects the raw pathname).
 * - x-add-random-suffix: 0 stores the exact pathname and a later PUT replaces
 *   it (SDK commit 70cc216: disabling the suffix is what makes put overwrite).
 * - After @vercel/blob 0.18.0 the live API reports
 *   contentDisposition "inline; filename=..." for a text upload
 *   (same integration test, updated in PR 563). The normal url is served
 *   with that type and disposition. GET is unauthenticated because put()
 *   requires access: "public".
 *
 * The client itself only forwards x-content-type and x-add-random-suffix
 * when the route sets those options (dist/chunk-HQN7NO6E.js createPutHeaders).
 * This route sets neither.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mock, before, after, test } from 'node:test';
import { chromium, type Browser } from '@playwright/test';

const TOKEN = 'placeholder-blob-token';

interface StoredBlob {
  requestedPathname: string;
  pathname: string;
  body: Buffer;
  contentType: string;
  contentDisposition: string;
  url: string;
}

const EXT_TYPE: Record<string, string> = {
  txt: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  svg: 'image/svg+xml',
  xml: 'application/xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

const store = new Map<string, StoredBlob>();
const puts: StoredBlob[] = [];

function extensionOf(pathname: string): string {
  const base = pathname.split('/').pop() ?? pathname;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

function contentTypeFor(pathname: string, header: string | undefined): string {
  if (header) return header;
  return EXT_TYPE[extensionOf(pathname)] ?? 'application/octet-stream';
}

function withRandomSuffix(pathname: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let suffix = '';
  for (let i = 0; i < 28; i++) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  const slash = pathname.lastIndexOf('/');
  const dot = pathname.lastIndexOf('.');
  if (dot > slash) {
    return `${pathname.slice(0, dot)}-${suffix}${pathname.slice(dot)}`;
  }
  return `${pathname}-${suffix}`;
}

function basename(pathname: string): string {
  return (pathname.split('/').pop() ?? pathname).replaceAll('"', '');
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

let baseUrl = '';

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'PUT') {
      if (!header(req, 'authorization')?.startsWith('Bearer ')) {
        sendJson(res, 403, { error: { code: 'forbidden', message: 'missing token' } });
        return;
      }
      const requested = decodeURIComponent(url.pathname.replace(/^\//, ''));
      const suffixHeader = header(req, 'x-add-random-suffix');
      const addSuffix = suffixHeader === undefined ? true : suffixHeader === '1';
      const pathname = addSuffix ? withRandomSuffix(requested) : requested;
      const body = await readBody(req);
      const contentType = contentTypeFor(requested, header(req, 'x-content-type'));
      const contentDisposition = `inline; filename="${basename(requested)}"`;
      const stored: StoredBlob = {
        requestedPathname: requested,
        pathname,
        body,
        contentType,
        contentDisposition,
        url: '',
      };
      stored.url = `${baseUrl}/${encodeURI(pathname)}`;
      store.set(pathname, stored);
      puts.push(stored);
      sendJson(res, 200, {
        url: stored.url,
        downloadUrl: `${stored.url}?download=1`,
        pathname: requested,
        contentType,
        contentDisposition,
      });
      return;
    }

    if (req.method === 'GET') {
      const pathname = decodeURIComponent(url.pathname.replace(/^\//, ''));
      const blob = store.get(pathname);
      if (!blob) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (url.searchParams.get('download') === '1') {
        res.writeHead(200, {
          'content-type': blob.contentType,
          'content-disposition': `attachment; filename="${basename(blob.requestedPathname)}"`,
        });
      } else {
        res.writeHead(200, {
          'content-type': blob.contentType,
          'content-disposition': blob.contentDisposition,
        });
      }
      res.end(blob.body);
      return;
    }

    res.writeHead(405);
    res.end();
  } catch (error) {
    res.writeHead(500);
    res.end(error instanceof Error ? error.message : 'error');
  }
});

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

let session: { user: { id: string; email: string } } | null = {
  user: { id: 'user-1', email: 'ada@example.com' },
};

mock.module('@/app/(auth)/auth', {
  namedExports: {
    auth: async () => session,
  },
});

process.env.BLOB_READ_WRITE_TOKEN = TOKEN;
process.env.VERCEL_BLOB_API_URL = 'http://127.0.0.1:9';

let POST: (request: Request) => Promise<Response>;
let browser: Browser;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const HTML = Buffer.from(
  '<!DOCTYPE html><html><head><title>rendered</title><script>document.title="html-ran"</script></head><body>marker</body></html>',
  'utf8',
);

const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="svg-ran"</script></svg>',
  'utf8',
);

before(async () => {
  const routeModule = await import('../app/(chat)/api/files/upload/route.ts');
  POST = routeModule.default?.POST ?? routeModule.POST;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('blob stand-in failed to listen');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.VERCEL_BLOB_API_URL = baseUrl;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

function resetStore() {
  store.clear();
  puts.length = 0;
  session = { user: { id: 'user-1', email: 'ada@example.com' } };
}

function uploadRequest(filename: string, mediaType: string, body: Buffer): Request {
  const file = new File([body], filename, { type: mediaType });
  const form = new FormData();
  form.append('file', file);
  return new Request('http://localhost/api/files/upload', {
    method: 'POST',
    body: form,
  });
}

async function openTitle(url: string): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 5000 });
    return await page.title();
  } finally {
    await page.close();
  }
}

test('signed-out callers are rejected and nothing is stored', async () => {
  resetStore();
  session = null;
  const response = await POST(uploadRequest('evil.html', 'image/png', HTML));
  assert.equal(response.status, 401);
  assert.equal(puts.length, 0);
});

test('an honest HTML or SVG media type is rejected and nothing is stored', async () => {
  resetStore();
  const html = await POST(uploadRequest('plain.html', 'text/html', HTML));
  assert.equal(html.status, 400);
  const svg = await POST(uploadRequest('plain.svg', 'image/svg+xml', SVG));
  assert.equal(svg.status, 400);
  assert.equal(puts.length, 0);
});

test('a real PNG is stored and served as an image', async () => {
  resetStore();
  const response = await POST(uploadRequest('pixel.png', 'image/png', PNG));
  assert.equal(response.status, 200);
  const payload = await response.json();
  const served = await fetch(payload.url);
  assert.equal(served.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
});

test('HTML labeled as an image is not published as an active document', async () => {
  await assertInactive('evil.html', 'image/png', HTML, 'html-ran');
});

test('SVG labeled as an image is not published as an active document', async () => {
  await assertInactive('evil.svg', 'image/png', SVG, 'svg-ran');
});

test('HTML labeled as JPEG is not published as an active document', async () => {
  await assertInactive('page.html', 'image/jpeg', HTML, 'html-ran');
});

test('a PNG whose filename ends in .html is not served as HTML', async () => {
  resetStore();
  const response = await POST(uploadRequest('photo.html', 'image/png', PNG));
  if (!response.ok) {
    assert.equal(puts.length, 0);
    return;
  }
  const payload = await response.json();
  const served = await fetch(payload.url);
  const type = served.headers.get('content-type');
  assert.ok(
    type === 'image/png' || type === 'image/jpeg',
    `photo.html was served as ${type} from ${payload.url}`,
  );
  const title = await openTitle(payload.url);
  assert.notEqual(title, 'rendered');
  assert.notEqual(title, 'html-ran');
});

test('a second upload does not replace the object from the first', async () => {
  resetStore();
  const first = await POST(uploadRequest('pixel.png', 'image/png', PNG));
  assert.equal(first.status, 200);
  const firstPayload = await first.json();
  const other = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const second = await POST(uploadRequest('pixel.png', 'image/png', other));
  assert.equal(second.status, 200);
  const secondPayload = await second.json();
  assert.notEqual(firstPayload.url, secondPayload.url);
  const stillFirst = Buffer.from(await (await fetch(firstPayload.url)).arrayBuffer());
  assert.deepEqual(stillFirst, PNG);
});

async function assertInactive(
  filename: string,
  mediaType: string,
  body: Buffer,
  scriptTitle: string,
) {
  resetStore();
  const response = await POST(uploadRequest(filename, mediaType, body));
  let servedType: string | null = null;
  let disposition: string | null = null;
  let title = '';
  if (response.ok) {
    const payload = await response.json();
    const served = await fetch(payload.url);
    servedType = served.headers.get('content-type');
    disposition = served.headers.get('content-disposition');
    title = await openTitle(payload.url);
  }
  assert.ok(
    !response.ok && puts.length === 0 && title !== scriptTitle && title !== 'rendered',
    `${filename} labeled ${mediaType} was published. status=${response.status} objects=${puts.length} content-type=${servedType} content-disposition=${disposition} document.title=${JSON.stringify(title)} requested=${puts.map((item) => item.requestedPathname).join(',')} stored=${puts.map((item) => item.pathname).join(',')}`,
  );
}
