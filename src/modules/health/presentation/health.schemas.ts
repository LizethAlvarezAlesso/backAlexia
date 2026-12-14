import { Type } from 'typebox';

export const LivenessResponse = Type.Object(
  { status: Type.Literal('ok') },
  { additionalProperties: false },
);

const DependencyCheck = Type.Object(
  {
    name: Type.String(),
    status: Type.Union([Type.Literal('up'), Type.Literal('down')]),
    duration_ms: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export const ReadinessResponse = Type.Object(
  {
    status: Type.Union([Type.Literal('ready'), Type.Literal('not_ready')]),
    checks: Type.Array(DependencyCheck),
  },
  { additionalProperties: false },
);

export const livenessRouteSchema = {
  tags: ['health'],
  summary: 'Liveness probe',
  description: 'Reports that the process is running. Never depends on external systems.',
  response: { 200: LivenessResponse },
} as const;

export const readinessRouteSchema = {
  tags: ['health'],
  summary: 'Readiness probe',
  description:
    'Reports whether this instance can safely serve traffic. Checks only critical dependencies ' +
    '(PostgreSQL, the source of truth for authorization). Failure details are logged, not returned.',
  response: { 200: ReadinessResponse, 503: ReadinessResponse },
} as const;
