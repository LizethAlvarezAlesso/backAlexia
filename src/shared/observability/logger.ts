import { pino, type Logger, type LoggerOptions } from 'pino';
import type { AppConfig } from '../../config/env.ts';

/**
 * Paths removed from every log line. Fastify's default request serializer does not log headers,
 * but any code that logs a request, headers or credentials object by mistake is covered here too.
 */
export const REDACTED_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  '*.password',
  '*.secret',
  '*.clientSecret',
  '*.client_secret',
  '*.token',
  '*.accessToken',
  '*.access_token',
  '*.refreshToken',
  '*.refresh_token',
  '*.connectionString',
  'password',
  'token',
  'accessToken',
  'connectionString',
];

export function buildLoggerOptions(config: AppConfig): LoggerOptions {
  const options: LoggerOptions = {
    level: config.logging.level,
    base: {
      service: config.app.name,
      version: config.app.version,
      environment: config.app.environment,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'message',
    formatters: {
      // Emit `"level":"info"` instead of the numeric level: easier to query in Azure Monitor.
      level: (label) => ({ level: label }),
    },
    redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
  };

  if (config.logging.format === 'pretty') {
    // pino-pretty is a development dependency; config validation forbids `pretty` in
    // staging/production, where it is not installed.
    options.transport = {
      target: 'pino-pretty',
      options: { translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname', messageKey: 'message' },
    };
  }
  return options;
}

export function createLogger(config: AppConfig): Logger {
  return pino(buildLoggerOptions(config));
}
