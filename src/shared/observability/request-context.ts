import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'x-request-id';
export const CORRELATION_ID_HEADER = 'x-correlation-id';

/**
 * Identifiers received from clients end up in logs and response headers, so only short values
 * made of safe characters are accepted (prevents log injection and header abuse).
 */
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function readSafeId(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && SAFE_ID.test(value) ? value : undefined;
}

/** Reuses a valid incoming X-Request-ID (e.g. from the ingress) or generates a new UUID. */
export function resolveRequestId(header: string | string[] | undefined): string {
  return readSafeId(header) ?? randomUUID();
}

/** The correlation id spans several requests/services; it defaults to the request id. */
export function resolveCorrelationId(
  header: string | string[] | undefined,
  requestId: string,
): string {
  return readSafeId(header) ?? requestId;
}
