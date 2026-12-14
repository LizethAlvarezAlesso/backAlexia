import { Type, type Static } from 'typebox';

/**
 * RFC 9457 Problem Details, the body of every error response
 * (Content-Type: application/problem+json).
 *
 * `code` and `requestId` are extension members: `code` is the stable identifier clients should
 * branch on; `requestId` lets support correlate a report with the logs.
 */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export const ProblemDetailsSchema = Type.Object(
  {
    type: Type.String(),
    title: Type.String(),
    status: Type.Integer({ minimum: 400, maximum: 599 }),
    detail: Type.String(),
    instance: Type.String(),
    code: Type.String(),
    requestId: Type.String(),
    errors: Type.Optional(
      Type.Array(
        Type.Object(
          { field: Type.String(), message: Type.String() },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);

export type ProblemDetails = Static<typeof ProblemDetailsSchema>;

/** `RESOURCE_ACCESS_DENIED` -> `urn:problem:resource-access-denied` */
export function problemTypeFor(code: string): string {
  return `urn:problem:${code.toLowerCase().replaceAll('_', '-')}`;
}
