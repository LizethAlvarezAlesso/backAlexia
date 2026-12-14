/**
 * Error taxonomy shared by every module.
 *
 * These classes are plain TypeScript and know nothing about HTTP: the presentation layer
 * (plugins/error-handler.plugin.ts) decides how each kind is exposed to clients.
 *
 * `code` is a stable, machine-readable UPPER_SNAKE_CASE identifier that clients may rely on.
 * `message` is written for developers and operators. It is shown to clients only for kinds
 * whose message is safe by construction (see `exposesMessage`); never put secrets, SQL or
 * internal identifiers in it.
 */
export const ERROR_KINDS = [
  'domain',
  'validation',
  'authentication',
  'authorization',
  'not_found',
  'conflict',
  'external_provider',
  'provider_timeout',
  'provider_unavailable',
  'infrastructure',
] as const;

export type ErrorKind = (typeof ERROR_KINDS)[number];

export interface ErrorOptions {
  readonly cause?: unknown;
}

export interface FieldViolation {
  /** JSON pointer or dotted path of the offending field. */
  readonly field: string;
  readonly message: string;
}

export abstract class AppError extends Error {
  abstract readonly kind: ErrorKind;
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
  }

  /** Whether `message` may be returned to API clients. Infrastructure details never are. */
  get exposesMessage(): boolean {
    return true;
  }
}

/** A business rule or invariant was violated. */
export class DomainError extends AppError {
  readonly kind = 'domain';
}

/** Input that passed transport-level schema validation but is still invalid. */
export class ValidationError extends AppError {
  readonly kind = 'validation';
  readonly violations: readonly FieldViolation[];

  constructor(
    message: string,
    violations: readonly FieldViolation[] = [],
    options?: ErrorOptions & { readonly code?: string },
  ) {
    super(options?.code ?? 'VALIDATION_FAILED', message, options);
    this.violations = violations;
  }
}

export class AuthenticationError extends AppError {
  readonly kind = 'authentication';
  constructor(code = 'AUTHENTICATION_REQUIRED', message = 'Authentication is required.') {
    super(code, message);
  }
}

export class AuthorizationError extends AppError {
  readonly kind = 'authorization';
  constructor(code = 'ACCESS_DENIED', message = 'You do not have access to this resource.') {
    super(code, message);
  }
}

export class ResourceNotFoundError extends AppError {
  readonly kind = 'not_found';
  constructor(code = 'RESOURCE_NOT_FOUND', message = 'The requested resource was not found.') {
    super(code, message);
  }
}

export class ConflictError extends AppError {
  readonly kind = 'conflict';
}

/** Base for failures of an external system (Power BI, Fabric, AI services, REST APIs...). */
export class ExternalProviderError extends AppError {
  readonly kind: 'external_provider' | 'provider_timeout' | 'provider_unavailable' =
    'external_provider';
  readonly provider: string;

  constructor(provider: string, code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
    this.provider = provider;
  }

  override get exposesMessage(): boolean {
    return false;
  }
}

export class ProviderTimeoutError extends ExternalProviderError {
  override readonly kind = 'provider_timeout';
  constructor(provider: string, options?: ErrorOptions) {
    super(provider, 'PROVIDER_TIMEOUT', `Provider "${provider}" did not respond in time.`, options);
  }
}

export class ProviderUnavailableError extends ExternalProviderError {
  override readonly kind = 'provider_unavailable';
  constructor(provider: string, options?: ErrorOptions) {
    super(provider, 'PROVIDER_UNAVAILABLE', `Provider "${provider}" is unavailable.`, options);
  }
}

/** Our own infrastructure failed (database, cache, configuration...). Never exposed in detail. */
export class InfrastructureError extends AppError {
  readonly kind = 'infrastructure';

  override get exposesMessage(): boolean {
    return false;
  }
}
