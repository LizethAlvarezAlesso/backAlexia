import { z } from 'zod';
import { booleanFromString, integerFromString } from './parsers.ts';

/** Push notifications through FCM (ADR-020). Only the worker sends; the API never needs a credential. */
export interface PushConfig {
  readonly enabled: boolean;
  readonly firebaseProjectId: string | null;
  /**
   * Path to the Firebase service account JSON. Locally a file outside the repository; in Azure a
   * Key Vault secret mounted as a file. Never the JSON itself.
   */
  readonly credentialsPath: string | null;
  readonly batchSize: number;
  /** Messages sent in parallel. */
  readonly concurrency: number;
  readonly maxAttempts: number;
}

const optionalText = z
  .string()
  .trim()
  .transform((value) => (value === '' ? null : value))
  .optional()
  .transform((value) => value ?? null);

export const pushEnvSchema = z.object({
  PUSH_ENABLED: booleanFromString.default(false),
  FIREBASE_PROJECT_ID: optionalText,
  GOOGLE_APPLICATION_CREDENTIALS: optionalText,
  PUSH_BATCH_SIZE: integerFromString({ min: 1, max: 500 }).default(50),
  PUSH_CONCURRENCY: integerFromString({ min: 1, max: 100 }).default(10),
  PUSH_MAX_ATTEMPTS: integerFromString({ min: 1, max: 20 }).default(5),
});

export type PushEnv = z.infer<typeof pushEnvSchema>;

export function toPushConfig(env: PushEnv): PushConfig {
  return {
    enabled: env.PUSH_ENABLED,
    firebaseProjectId: env.FIREBASE_PROJECT_ID,
    credentialsPath: env.GOOGLE_APPLICATION_CREDENTIALS,
    batchSize: env.PUSH_BATCH_SIZE,
    concurrency: env.PUSH_CONCURRENCY,
    maxAttempts: env.PUSH_MAX_ATTEMPTS,
  };
}

/** Checked by the worker only (src/worker.ts): push settings never stop the API. */
export function pushConfigIssues(push: PushConfig): string[] {
  if (!push.enabled) return [];
  const issues: string[] = [];
  if (push.firebaseProjectId === null)
    issues.push('FIREBASE_PROJECT_ID: required when PUSH_ENABLED=true');
  if (push.credentialsPath === null) {
    issues.push(
      'GOOGLE_APPLICATION_CREDENTIALS: required when PUSH_ENABLED=true (path to the service account file)',
    );
  }
  return issues;
}
