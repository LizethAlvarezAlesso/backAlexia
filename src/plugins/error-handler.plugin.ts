import { STATUS_CODES } from 'node:http';
import fp from 'fastify-plugin';
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, ValidationError, type ErrorKind } from '../shared/errors/index.ts';
import {
  PROBLEM_CONTENT_TYPE,
  problemTypeFor,
  type ProblemDetails,
} from '../shared/http/problem-details.ts';

/** The only place where error kinds become HTTP status codes. */
export const STATUS_BY_KIND: Readonly<Record<ErrorKind, number>> = {
  validation: 400,
  authentication: 401,
  authorization: 403,
  not_found: 404,
  conflict: 409,
  domain: 422,
  infrastructure: 500,
  external_provider: 502,
  provider_unavailable: 503,
  provider_timeout: 504,
};

const GENERIC_SERVER_DETAIL =
  'An unexpected error occurred. Quote the requestId when reporting it.';

/** Stable codes for errors raised by Fastify itself and its plugins (not by our code). */
const CODE_BY_STATUS: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'AUTHENTICATION_REQUIRED',
  403: 'ACCESS_DENIED',
  404: 'ROUTE_NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  406: 'NOT_ACCEPTABLE',
  408: 'REQUEST_TIMEOUT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMIT_EXCEEDED',
  503: 'SERVICE_UNAVAILABLE',
};

interface ResolvedProblem {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly errors?: ProblemDetails['errors'];
}

/** Errors thrown by Fastify/plugins carry a statusCode; rate-limit throws a plain object. */
function readStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  const { statusCode } = error;
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : undefined;
}

function readMessage(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('message' in error)) return undefined;
  return typeof error.message === 'string' ? error.message : undefined;
}

function isSchemaValidationError(error: unknown): error is FastifyError {
  return (
    error instanceof Error &&
    'validation' in error &&
    Array.isArray((error as FastifyError).validation)
  );
}

function fromSchemaValidation(error: FastifyError): ResolvedProblem {
  const context = error.validationContext ?? 'request';
  const errors = (error.validation ?? []).map((issue) => {
    const missing = issue.params['missingProperty'];
    const path =
      typeof missing === 'string' ? `${issue.instancePath}/${missing}` : issue.instancePath;
    return { field: `${context}${path}`, message: issue.message ?? 'is invalid' };
  });
  return {
    status: 400,
    code: 'REQUEST_VALIDATION_FAILED',
    detail: 'The request does not match the expected schema.',
    errors,
  };
}

export function resolveProblem(error: unknown): ResolvedProblem {
  if (error instanceof AppError) {
    const status = STATUS_BY_KIND[error.kind];
    const detail = error.exposesMessage ? error.message : (STATUS_CODES[status] ?? 'Error');
    if (error instanceof ValidationError && error.violations.length > 0) {
      return { status, code: error.code, detail, errors: [...error.violations] };
    }
    return { status, code: error.code, detail };
  }

  if (isSchemaValidationError(error)) return fromSchemaValidation(error);

  const status = readStatusCode(error);
  if (status !== undefined && status < 500) {
    // Client errors raised by the framework (bad JSON, unsupported media type, rate limit...).
    return {
      status,
      code: CODE_BY_STATUS[status] ?? `HTTP_${status}`,
      detail: readMessage(error) ?? STATUS_CODES[status] ?? 'Request error',
    };
  }

  // Anything else is a bug or an infrastructure failure: never leak its message.
  const serverStatus = status ?? 500;
  return {
    status: serverStatus,
    code: CODE_BY_STATUS[serverStatus] ?? 'INTERNAL_ERROR',
    detail: GENERIC_SERVER_DETAIL,
  };
}

function sendProblem(request: FastifyRequest, reply: FastifyReply, problem: ResolvedProblem) {
  const body: ProblemDetails = {
    type: problemTypeFor(problem.code),
    title: STATUS_CODES[problem.status] ?? 'Error',
    status: problem.status,
    detail: problem.detail,
    // Path only: query strings may carry data that must not be echoed back.
    instance: request.url.split('?', 1)[0] ?? '/',
    code: problem.code,
    requestId: request.id,
    ...(problem.errors === undefined ? {} : { errors: problem.errors }),
  };
  return reply
    .code(problem.status)
    .header('content-type', PROBLEM_CONTENT_TYPE)
    .header('cache-control', 'no-store')
    .send(body);
}

/**
 * Centralised error translation (RFC 9457). Registered with fastify-plugin so it applies to every
 * route; a module may still set its own handler inside its encapsulated context if it must.
 */
const errorHandler: FastifyPluginAsync = async (app) => {
  app.setErrorHandler((error, request, reply) => {
    const problem = resolveProblem(error);
    if (problem.status >= 500) {
      request.log.error({ err: error, error_code: problem.code }, 'Request failed');
    } else {
      request.log.info(
        { error_code: problem.code, http_status: problem.status },
        'Request rejected',
      );
    }
    return sendProblem(request, reply, problem);
  });

  app.setNotFoundHandler((request, reply) =>
    sendProblem(request, reply, {
      status: 404,
      code: 'ROUTE_NOT_FOUND',
      detail: `Route ${request.method} ${request.url.split('?', 1)[0] ?? '/'} does not exist.`,
    }),
  );
};

export const errorHandlerPlugin = fp(errorHandler, { name: 'error-handler' });
