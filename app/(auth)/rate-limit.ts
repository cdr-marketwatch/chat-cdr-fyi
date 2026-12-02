import 'server-only';

import { createHash } from 'node:crypto';

import { releaseAuthAttempt, reserveAuthAttempt } from '@/lib/db/queries';

const WINDOW_SECONDS = 15 * 60;
const MAX_FAILURES_PER_EMAIL = 5;
const MAX_FAILURES_PER_ADDRESS = 10;

// Next.js keeps any x-forwarded-for the client sends, so the header is only
// trusted where the platform (Vercel) or a configured proxy overwrites it.
// Without such a header every client shares one address bucket.
function getTrustedAddressHeader() {
  if (process.env.AUTH_TRUSTED_IP_HEADER) {
    return process.env.AUTH_TRUSTED_IP_HEADER.toLowerCase();
  }

  if (process.env.VERCEL) {
    return 'x-forwarded-for';
  }

  return null;
}

function getClientAddress(headers: Headers) {
  const headerName = getTrustedAddressHeader();
  const value = headerName ? headers.get(headerName) : null;
  const address = value?.split(',').at(-1)?.trim();

  return address || 'untrusted';
}

function hashKey(key: string) {
  return createHash('sha256').update(key).digest('hex');
}

async function reserve(key: string, limit: number) {
  const hashedKey = hashKey(key);
  const { count, windowId } = await reserveAuthAttempt({
    key: hashedKey,
    windowSeconds: WINDOW_SECONDS,
  });

  return {
    allowed: count <= limit,
    release: () => releaseAuthAttempt({ key: hashedKey, windowId }),
  };
}

// Every attempt is counted up front; only an attempt that succeeds gives its
// slot back, so the limits count failed and refused attempts.
export async function reserveSignInAttempt({
  email,
  headers,
}: {
  email: string;
  headers: Headers;
}) {
  const reservations = await Promise.all([
    reserve(`email:${email.trim().toLowerCase()}`, MAX_FAILURES_PER_EMAIL),
    reserve(`address:${getClientAddress(headers)}`, MAX_FAILURES_PER_ADDRESS),
  ]);

  return {
    allowed: reservations.every((reservation) => reservation.allowed),
    release: async () => {
      await Promise.all(
        reservations.map((reservation) => reservation.release()),
      );
    },
  };
}

export async function reserveRegistrationAttempt(headers: Headers) {
  return reserve(
    `address:${getClientAddress(headers)}`,
    MAX_FAILURES_PER_ADDRESS,
  );
}
