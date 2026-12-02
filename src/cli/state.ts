import { readFileSync } from 'node:fs';
import { tokenFromUserToken } from '../core/auth';

export interface AccountState {
  token?: string;
  cookieHeader?: string;
  source: string;
}

interface StateCookie {
  name?: string;
  value?: string;
  domain?: string;
  /** Playwright stores the cookie path; missing means "/" (RFC 6265 default). */
  path?: string;
  /** Unix seconds; -1 (or missing) means a session cookie. */
  expires?: number;
  secure?: boolean;
}

interface StateOrigin {
  origin?: string;
  localStorage?: Array<{ name?: string; value?: string }>;
}

interface StorageStateFile {
  cookies?: StateCookie[];
  origins?: StateOrigin[];
}

const CHAT_HOST = 'chat.deepseek.com';

/** Every request the CLI makes lives under this prefix (see `core/repository.ts`). */
const DELETE_PATH = '/api/v0/chat_session/delete';

/**
 * Playwright's storageState carries both halves of the web session:
 * cookies (session identity) and localStorage.userToken (bearer token).
 * Reading it directly keeps the CLI free of a Playwright runtime dependency.
 */
export function readStorageState(filePath: string): AccountState {
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as StorageStateFile;

  const token = findToken(raw);
  const cookieHeader = buildCookieHeader(raw);

  return {
    token,
    cookieHeader: cookieHeader || undefined,
    source: filePath,
  };
}

function findToken(state: StorageStateFile): string | undefined {
  const origins = state.origins ?? [];

  for (const origin of origins) {
    if (safeHost(origin.origin) !== CHAT_HOST) continue;
    const entry = (origin.localStorage ?? []).find(item => item.name === 'userToken');
    const token = tokenFromUserToken(entry?.value);
    if (token) return token;
  }

  return undefined;
}

/**
 * Forward only what a browser would already attach to a chat.deepseek.com request:
 * the parent-domain cookie and cookies set on the chat host itself. Host-only cookies
 * from sibling subdomains (api./platform./share.) never belong on this request.
 *
 * Domain alone is not enough: `path` and `expires` decide too. A cookie scoped to
 * `/account` would never travel with the delete POST, and an expired one is dead weight
 * (or a stale duplicate of the live one) — forwarding either hands the delete endpoint a
 * credential it should never see.
 */
function buildCookieHeader(state: StorageStateFile, now: number = Date.now()): string {
  const cookies = (state.cookies ?? []).filter(cookie => {
    const domain = (cookie.domain ?? '').toLowerCase();
    return (
      Boolean(cookie.name && cookie.value) &&
      isChatScopedCookieDomain(domain) &&
      pathCovers(cookie.path, DELETE_PATH) &&
      !isExpired(cookie.expires, now)
    );
  });

  return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
}

function isChatScopedCookieDomain(domain: string): boolean {
  if (domain === '.deepseek.com') return true;
  return domain.replace(/^\./, '') === CHAT_HOST;
}

/** RFC 6265 path-match, checked against the request that matters most: the delete POST. */
function pathCovers(cookiePath: string | undefined, requestPath: string): boolean {
  const path = (cookiePath ?? '/').trim() || '/';
  if (!path.startsWith('/')) return false;
  if (requestPath === path) return true;
  if (!requestPath.startsWith(path)) return false;
  return path.endsWith('/') || requestPath.charAt(path.length) === '/';
}

function isExpired(expires: number | undefined, now: number): boolean {
  if (typeof expires !== 'number' || !Number.isFinite(expires)) return false;
  if (expires <= 0) return false; // -1 = session cookie
  return expires * 1000 <= now;
}

function safeHost(origin?: string): string {
  if (!origin) return '';
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return '';
  }
}
