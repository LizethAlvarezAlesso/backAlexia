import { cert, deleteApp, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import type { PushProvider, PushResult } from '../application/ports/push-ports.ts';
import { PUSH_ERROR } from '../domain/push.ts';

/** How long FCM keeps an undelivered message for an offline browser. */
const TIME_TO_LIVE_SECONDS = 24 * 60 * 60;

const INVALID_TOKEN = new Set(['invalid-registration-token', 'registration-token-not-registered']);
const RETRYABLE = new Set([
  'server-unavailable',
  'internal-error',
  'unavailable',
  'message-rate-exceeded',
  'device-message-rate-exceeded',
]);
/** Configuration or payload problems: retrying the same message cannot fix them. */
const REJECTED = new Set([
  'invalid-argument',
  'mismatched-credential',
  'third-party-auth-error',
  'invalid-payload',
]);

const toCode = (reason: string) =>
  reason
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .slice(0, 64);

/** Maps an FCM error to a result. Only the code survives: never the message, never the token. */
export function classifyFcmError(error: unknown): PushResult {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '';
  const reason = code.replace(/^messaging\//, '');
  if (INVALID_TOKEN.has(reason)) return { kind: 'invalid-token', code: toCode(reason) };
  if (REJECTED.has(reason)) return { kind: 'rejected', code: toCode(reason) };
  if (RETRYABLE.has(reason)) return { kind: 'retryable', code: toCode(reason) };
  return { kind: 'retryable', code: PUSH_ERROR.PROVIDER_ERROR };
}

export interface FcmPushProvider {
  readonly provider: PushProvider;
  dispose(): Promise<void>;
}

/**
 * Firebase Cloud Messaging adapter (ADR-020). Sends data-only messages: the browser's service
 * worker displays them and decides what a click opens, so no URL is ever part of the message.
 * The service account is read from a file path given by configuration (outside the repository
 * locally, Key Vault in Azure).
 */
export function createFcmPushProvider(options: {
  readonly projectId: string;
  readonly credentialsPath: string;
  readonly appName: string;
}): FcmPushProvider {
  const app = initializeApp(
    { credential: cert(options.credentialsPath), projectId: options.projectId },
    options.appName,
  );
  const messaging = getMessaging(app);
  return {
    provider: {
      async send({ token, notificationId, title, body }) {
        try {
          await messaging.send({
            token,
            data: { notificationId: String(notificationId), title, body },
            webpush: { headers: { Urgency: 'normal', TTL: String(TIME_TO_LIVE_SECONDS) } },
          });
          return { kind: 'sent' };
        } catch (error) {
          return classifyFcmError(error);
        }
      },
    },
    dispose: () => deleteApp(app),
  };
}
