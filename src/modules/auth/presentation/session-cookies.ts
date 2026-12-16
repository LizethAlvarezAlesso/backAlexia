import { createHash, timingSafeEqual } from 'node:crypto';
import type {} from '@fastify/cookie';
import type { FastifyReply } from 'fastify';
import type { AuthConfig } from '../../../config/auth.ts';

/** Readable by the frontend's JavaScript, which echoes it in the X-XSRF-TOKEN header. */
export const CSRF_COOKIE_NAME = 'XSRF-TOKEN';
export const CSRF_HEADER_NAME = 'x-xsrf-token';

/**
 * CSRF token bound to the session: a digest of the (HttpOnly) session token. A script on another
 * site can neither read it nor compute it, and a cookie planted from a sibling subdomain does not
 * match the session. No server secret is needed.
 */
export function csrfTokenFor(sessionToken: string): string {
  return createHash('sha256').update(`csrf:${sessionToken}`, 'utf8').digest('base64url');
}

export function isValidCsrfToken(sessionToken: string, received: unknown): boolean {
  if (typeof received !== 'string' || received === '') return false;
  const expected = Buffer.from(csrfTokenFor(sessionToken));
  const actual = Buffer.from(received);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Session cookie: HttpOnly, Secure, SameSite=Lax, host-only. Without "remember me" it is a
 * browser-session cookie; with it, it lasts until the server-side session expires. The server
 * session (idle + absolute timeouts) is what really decides, never the cookie lifetime.
 */
export function setSessionCookies(
  reply: FastifyReply,
  config: AuthConfig['session'],
  session: { readonly token: string; readonly expiresAt: Date; readonly persistent: boolean },
): void {
  const common = {
    path: '/',
    secure: config.cookieSecure,
    sameSite: 'lax',
    ...(session.persistent ? { expires: session.expiresAt } : {}),
  } as const;
  reply.setCookie(config.cookieName, session.token, { ...common, httpOnly: true });
  reply.setCookie(CSRF_COOKIE_NAME, csrfTokenFor(session.token), { ...common, httpOnly: false });
}

export function clearSessionCookies(reply: FastifyReply, config: AuthConfig['session']): void {
  const common = { path: '/', secure: config.cookieSecure, sameSite: 'lax' } as const;
  reply.clearCookie(config.cookieName, { ...common, httpOnly: true });
  reply.clearCookie(CSRF_COOKIE_NAME, { ...common, httpOnly: false });
}
