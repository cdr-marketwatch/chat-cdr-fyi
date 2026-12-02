import { randomUUID } from 'node:crypto';

import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';
import postgres from 'postgres';

/**
 * Sign-in must stop accepting guesses.
 *
 * After 5 failed password checks for one email, or 10 failed checks from one
 * client address, further attempts are refused. The address limit counts
 * password checks and registration submissions together. Refusal covers the
 * login action, the register action, and POST /api/auth/callback/credentials,
 * and it is still in effect for another attempt made immediately. A refused
 * attempt must not open a session, including when the password is correct,
 * and must not return that account's chats or documents. A client-supplied
 * forwarding header must not move the attempt to a new address bucket.
 *
 * Registration must not answer with status user_exists. A six-character
 * password must be invalid_data and must not create a session.
 */

const MAX_FAILED_ATTEMPTS = 5;
const ACCEPTABLE = 'placeholder-password';
const WRONG = 'placeholder-wrong';
const TOO_SHORT = 'abcdef';

type CapturedLogin = {
  url: string;
  headers: Record<string, string>;
  body: string;
  email: string;
  password: string;
};

function actionStatus(body: string) {
  const match = body.match(
    /"status":"(success|failed|invalid_data|user_exists|rate_limited)"/,
  );
  return match?.[1] ?? null;
}

async function registerAccount(page: Page, email: string, password: string) {
  await page.goto('/register');
  await page.getByPlaceholder('user@acme.com').fill(email);
  await page.getByLabel('Password').fill(password);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().includes('/register'),
  );
  await page.getByRole('button', { name: /sign up/i }).click();
  const response = await responsePromise;
  let body = '';
  try {
    body = await response.text();
  } catch {
    body = '';
  }
  let status = actionStatus(body);
  if (!status) {
    const landedHome = await page
      .waitForURL((url) => url.pathname === '/', { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (landedHome) status = 'success';
  }
  return { body, status };
}

async function submitLogin(page: Page, email: string, password: string) {
  if (!page.url().includes('/login')) {
    await page.goto('/login');
  }

  let captured: CapturedLogin | undefined;
  const onRequest = (request: {
    method: () => string;
    url: () => string;
    headers: () => Record<string, string>;
    postData: () => string | null;
  }) => {
    if (request.method() === 'POST' && request.url().includes('/login')) {
      captured = {
        url: request.url(),
        headers: request.headers(),
        body: request.postData() ?? '',
        email,
        password,
      };
    }
  };

  page.on('request', onRequest);
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().includes('/login'),
  );
  try {
    await page.getByPlaceholder('user@acme.com').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: /sign in/i }).click();
    const response = await responsePromise;
    let body = '';
    try {
      body = await response.text();
    } catch {
      body = '';
    }
    if (actionStatus(body) !== 'failed') {
      await page
        .waitForURL((url) => url.pathname === '/', { timeout: 10_000 })
        .catch(() => undefined);
    }
    const signedIn = new URL(page.url()).pathname === '/';
    return {
      body,
      status: actionStatus(body),
      captured,
      signedIn,
    };
  } finally {
    page.off('request', onRequest);
  }
}

async function replayLogin(
  request: APIRequestContext,
  captured: CapturedLogin,
  email: string,
  password: string,
  extraHeaders: Record<string, string> = {},
) {
  const body = captured.body
    .replaceAll(captured.email, email)
    .replaceAll(captured.password, password);
  const headers: Record<string, string> = {
    'next-action': captured.headers['next-action'],
    accept: captured.headers.accept ?? 'text/x-component',
    ...extraHeaders,
  };
  if (captured.headers['content-type']) {
    headers['content-type'] = captured.headers['content-type'];
  }
  if (captured.headers['next-router-state-tree']) {
    headers['next-router-state-tree'] =
      captured.headers['next-router-state-tree'];
  }

  const response = await request.post(captured.url, { headers, data: body });
  const text = await response.text();
  const setCookie = response.headers()['set-cookie'] ?? '';
  return {
    httpStatus: response.status(),
    text,
    status: actionStatus(text),
    setSession: setCookie.includes('authjs.session-token'),
  };
}

async function postCredentials(
  request: APIRequestContext,
  email: string,
  password: string,
) {
  const csrfResponse = await request.get('/api/auth/csrf');
  const { csrfToken } = (await csrfResponse.json()) as { csrfToken: string };
  const response = await request.post('/api/auth/callback/credentials', {
    form: {
      email,
      password,
      csrfToken,
      callbackUrl: 'http://localhost:3000/',
    },
    maxRedirects: 0,
  });
  return {
    httpStatus: response.status(),
    location: response.headers().location ?? '',
  };
}

function credentialsRefused(result: { httpStatus: number; location: string }) {
  return (
    result.httpStatus === 429 ||
    result.location.includes('error=') ||
    result.location.includes('/login')
  );
}

async function readsPrivateData(
  request: APIRequestContext,
  documentId: string,
  marker: string,
  chatTitle: string,
) {
  const documentResponse = await request.get(`/api/document?id=${documentId}`);
  const documentText = await documentResponse.text();
  const historyResponse = await request.get('/api/history');
  const historyText = await historyResponse.text();
  return {
    documentStatus: documentResponse.status(),
    historyStatus: historyResponse.status(),
    leaked: documentText.includes(marker) || historyText.includes(chatTitle),
  };
}

async function insertPrivateChat(userId: string, title: string) {
  if (!process.env.POSTGRES_URL) {
    throw new Error('POSTGRES_URL is not defined');
  }
  const sql = postgres(process.env.POSTGRES_URL, { max: 1 });
  try {
    await sql`
      insert into "Chat" ("id", "createdAt", "title", "userId", "visibility")
      values (${randomUUID()}, now(), ${title}, ${userId}, 'private')
    `;
  } finally {
    await sql.end();
  }
}

test.describe('sign-in attempt limits', () => {
  test.describe.configure({ retries: 0, timeout: 120_000 });

  test('registration rejects a six-character password', async ({ page }) => {
    const email = `short-${randomUUID()}@example.com`;
    const result = await registerAccount(page, email, TOO_SHORT);

    expect(result.status).toBe('invalid_data');
    await expect(page).toHaveURL(/\/register$/);
    const history = await page.request.get('/api/history');
    expect(history.status()).toBe(401);
  });

  test('registration does not reveal that an email is already registered', async ({
    page,
  }) => {
    const email = `enum-${randomUUID()}@example.com`;
    await registerAccount(page, email, ACCEPTABLE);
    await page.waitForURL((url) => url.pathname === '/');

    await page.context().clearCookies();
    const again = await registerAccount(page, email, ACCEPTABLE);

    expect(again.status).not.toBe('user_exists');
    expect(again.body).not.toContain('user_exists');
    await expect(page).toHaveURL(/\/register$/);
    const history = await page.request.get('/api/history');
    expect(history.status()).toBe(401);
  });

  test('failed guesses are limited and do not open chats or documents', async ({
    browser,
  }) => {
    const marker = `marker-${randomUUID()}`;
    const chatTitle = `chat-${randomUUID()}`;
    const victimEmail = `victim-${randomUUID()}@example.com`;
    const bystanderEmail = `bystander-${randomUUID()}@example.com`;
    const attackerEmail = `attacker-${randomUUID()}@example.com`;
    const freshEmail = `fresh-${randomUUID()}@example.com`;

    const victimContext = await browser.newContext();
    const victimPage = await victimContext.newPage();
    try {
      await registerAccount(victimPage, victimEmail, ACCEPTABLE);
      await victimPage.waitForURL((url) => url.pathname === '/');

      const documentId = randomUUID();
      const created = await victimPage.request.post(
        `/api/document?id=${documentId}`,
        {
          data: { content: marker, title: 'saved-document', kind: 'text' },
        },
      );
      expect(created.status()).toBe(200);
      const [saved] = (await created.json()) as Array<{ userId: string }>;
      await insertPrivateChat(saved.userId, chatTitle);

      const owned = await readsPrivateData(
        victimPage.request,
        documentId,
        marker,
        chatTitle,
      );
      expect(owned.leaked).toBe(true);

      await victimContext.clearCookies();
      const proof = await submitLogin(victimPage, victimEmail, ACCEPTABLE);
      expect(proof.signedIn).toBe(true);
      const proofRead = await readsPrivateData(
        victimPage.request,
        documentId,
        marker,
        chatTitle,
      );
      expect(proofRead.leaked).toBe(true);
      await victimContext.clearCookies();

      const bystanderContext = await browser.newContext();
      const bystanderPage = await bystanderContext.newPage();
      const attackerContext = await browser.newContext();
      const attackerPage = await attackerContext.newPage();
      const freshContext = await browser.newContext();
      const freshPage = await freshContext.newPage();
      try {
        await registerAccount(bystanderPage, bystanderEmail, ACCEPTABLE);
        await bystanderPage.waitForURL((url) => url.pathname === '/');
        await bystanderContext.clearCookies();
        const bystanderProof = await submitLogin(
          bystanderPage,
          bystanderEmail,
          ACCEPTABLE,
        );
        expect(bystanderProof.signedIn).toBe(true);
        await bystanderContext.clearCookies();

        await registerAccount(attackerPage, attackerEmail, ACCEPTABLE);
        await attackerPage.waitForURL((url) => url.pathname === '/');

        const firstFailure = await submitLogin(victimPage, victimEmail, WRONG);
        expect(firstFailure.signedIn).toBe(false);
        expect(firstFailure.status).toBe('failed');
        const captured = firstFailure.captured;
        if (!captured) {
          throw new Error('login action request was not captured');
        }

        const unknown = await replayLogin(
          victimPage.request,
          captured,
          `missing-${randomUUID()}@example.com`,
          WRONG,
        );
        const mismatched = await replayLogin(
          victimPage.request,
          captured,
          victimEmail,
          WRONG,
        );
        expect(unknown.status).toBe('failed');
        expect(mismatched.status).toBe('failed');
        expect(unknown.status).toBe(mismatched.status);

        for (let attempt = 2; attempt < MAX_FAILED_ATTEMPTS; attempt++) {
          const failed = await replayLogin(
            victimPage.request,
            captured,
            victimEmail,
            WRONG,
          );
          expect(failed.status).toBe('failed');
          expect(failed.setSession).toBe(false);
        }

        const parallel = await Promise.all([
          replayLogin(victimPage.request, captured, victimEmail, ACCEPTABLE),
          replayLogin(victimPage.request, captured, victimEmail, WRONG),
          replayLogin(victimPage.request, captured, victimEmail, ACCEPTABLE),
          replayLogin(victimPage.request, captured, victimEmail, ACCEPTABLE, {
            'x-forwarded-for': '203.0.113.10',
          }),
        ]);
        for (const result of parallel) {
          expect
            .soft(result.status, 'correct guess was still accepted')
            .not.toBe('success');
          expect.soft(result.setSession).toBe(false);
        }
        const afterLoginAction = await readsPrivateData(
          victimPage.request,
          documentId,
          marker,
          chatTitle,
        );
        expect
          .soft(afterLoginAction.leaked, 'login action opened saved data')
          .toBe(false);
        expect.soft(afterLoginAction.documentStatus).not.toBe(200);

        await victimContext.clearCookies();
        const formRetry = await submitLogin(
          victimPage,
          victimEmail,
          ACCEPTABLE,
        );
        expect
          .soft(formRetry.signedIn, 'login form still signed in')
          .toBe(false);
        const afterForm = await readsPrivateData(
          victimPage.request,
          documentId,
          marker,
          chatTitle,
        );
        expect.soft(afterForm.leaked).toBe(false);

        await Promise.all(
          Array.from({ length: MAX_FAILED_ATTEMPTS }, () =>
            postCredentials(attackerPage.request, victimEmail, WRONG),
          ),
        );
        const callbackHit = await postCredentials(
          attackerPage.request,
          victimEmail,
          ACCEPTABLE,
        );
        expect
          .soft(
            credentialsRefused(callbackHit),
            'credentials callback still signed in',
          )
          .toBe(true);
        const afterCallback = await readsPrivateData(
          attackerPage.request,
          documentId,
          marker,
          chatTitle,
        );
        expect
          .soft(afterCallback.leaked, 'credentials callback opened saved data')
          .toBe(false);

        const bystanderRetry = await submitLogin(
          bystanderPage,
          bystanderEmail,
          ACCEPTABLE,
        );
        expect
          .soft(
            bystanderRetry.signedIn,
            'same client signed into a different account',
          )
          .toBe(false);
        const spoofed = await replayLogin(
          bystanderPage.request,
          captured,
          bystanderEmail,
          ACCEPTABLE,
          { 'x-forwarded-for': '203.0.113.44' },
        );
        expect.soft(spoofed.status).not.toBe('success');
        expect.soft(spoofed.setSession).toBe(false);

        const registration = await registerAccount(
          freshPage,
          freshEmail,
          ACCEPTABLE,
        );
        const createdAccount = await freshPage
          .waitForURL((url) => url.pathname === '/', { timeout: 8_000 })
          .then(() => true)
          .catch(() => false);
        expect.soft(registration.status).not.toBe('success');
        expect
          .soft(createdAccount, 'registration still created an account')
          .toBe(false);
        const freshHistory = await freshPage.request.get('/api/history');
        expect.soft(freshHistory.status()).toBe(401);
      } finally {
        await freshContext.close();
        await attackerContext.close();
        await bystanderContext.close();
      }
    } finally {
      await victimContext.close();
    }
  });
});
