/**
 * Push notifications (ADR-020). Pure rules: no provider SDK here.
 */

export const PUSH_PLATFORMS = ['WEB'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/** FCM registration tokens are opaque; this bound and alphabet only reject garbage. */
export const DEVICE_TOKEN_MAX_LENGTH = 4096;
export const DEVICE_TOKEN_PATTERN = '^[A-Za-z0-9_:.\\-]+$';
export const DEVICE_LABEL_MAX_LENGTH = 100;

/** Error codes stored on a delivery (never provider messages). */
export const PUSH_ERROR = {
  /** The device's session ended (logout, revocation, expiry): sending would reach a signed-out browser. */
  SESSION_ENDED: 'SESSION_ENDED',
  /** The provider says the token is no longer valid; the device is revoked. */
  TOKEN_INVALID: 'TOKEN_INVALID',
  /** The worker died holding the delivery and no attempt is left. */
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  /** The provider failed in a way we could not classify. */
  PROVIDER_ERROR: 'PROVIDER_ERROR',
} as const;

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg\//, 'Edge'],
  [/\b(OPR|Opera)\//, 'Opera'],
  [/\bFirefox\//, 'Firefox'],
  [/\bChrome\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/Windows/, 'Windows'],
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/**
 * A short, human label for the device ("Chrome en Windows"), derived on the server from the
 * User-Agent so the person can recognise their browsers later. Never the raw header.
 */
export function deviceLabel(userAgent: string | undefined): string | null {
  if (userAgent === undefined || userAgent.trim() === '') return null;
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (browser === undefined && system === undefined) return 'Navegador';
  const label = [browser ?? 'Navegador', system].filter(Boolean).join(' en ');
  return label.slice(0, DEVICE_LABEL_MAX_LENGTH);
}
