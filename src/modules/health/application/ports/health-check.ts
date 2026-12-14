/**
 * Output port: a dependency the instance needs in order to serve traffic safely.
 *
 * Register only critical dependencies for readiness (PostgreSQL, because authorization depends
 * on it). Optional integrations such as Power BI, Fabric or AI services must NOT be readiness
 * checks: their outage would pull every healthy replica out of the load balancer.
 */
export interface HealthCheck {
  readonly name: string;
  /** Resolves when the dependency is usable; rejects otherwise. Should honour the signal. */
  check(signal: AbortSignal): Promise<void>;
}
