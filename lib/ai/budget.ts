import { isIP } from 'node:net';

function limitFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** Budgets on model-invoking chat requests, counted per UTC day. */
export const chatBudget = {
  maxRequestsPerUserPerDay: limitFromEnv(
    'CHAT_MAX_REQUESTS_PER_USER_PER_DAY',
    3,
  ),
  maxRequestsPerIpPerDay: limitFromEnv('CHAT_MAX_REQUESTS_PER_IP_PER_DAY', 5),
  maxUserMessageChars: limitFromEnv('CHAT_MAX_USER_MESSAGE_CHARS', 4000),
  maxAttachmentsPerMessage: 4,
};

function expandIPv6(address: string): Array<string> {
  let normalized = address;

  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    const [a, b, c, d] = normalized
      .slice(lastColon + 1)
      .split('.')
      .map(Number);
    normalized = `${normalized.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head, tail] = normalized.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const zeroes =
    tail === undefined
      ? []
      : new Array(8 - headGroups.length - tailGroups.length).fill('0');

  return [...headGroups, ...zeroes, ...tailGroups].map((group) =>
    Number.parseInt(group, 16).toString(16),
  );
}

/**
 * Identifies the client by the first x-forwarded-for address, which the
 * hosting proxy sets. IPv6 clients are grouped by /64, the smallest block a
 * single subscriber is usually assigned.
 */
export function getClientIpKey(headers: Headers): string {
  const candidate =
    headers.get('x-forwarded-for')?.split(',')[0]?.trim().split('%')[0] ?? '';

  switch (isIP(candidate)) {
    case 4:
      return candidate;
    case 6: {
      const mapped = candidate.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
      if (mapped && isIP(mapped[1]) === 4) {
        return mapped[1];
      }
      return `${expandIPv6(candidate).slice(0, 4).join(':')}::/64`;
    }
    default:
      return 'unknown';
  }
}
