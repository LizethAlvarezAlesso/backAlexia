import type { PostgresConnection } from '../../../shared/database/postgres.ts';
import type { HealthCheck } from '../application/ports/health-check.ts';

export function createPostgresHealthCheck(
  connection: Pick<PostgresConnection, 'ping'>,
): HealthCheck {
  return {
    name: 'postgres',
    // node-postgres cannot cancel a query through an AbortSignal; the use case's timeout and the
    // pool's connection timeout bound how long this can take.
    check: () => connection.ping(),
  };
}
