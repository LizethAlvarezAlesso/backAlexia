import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';

/** Which sessions are still open, for features that must stop when a person signs out. */
export interface SessionActivityReader {
  /** Of the given ids, those neither revoked nor expired (sorted). */
  activeSessionIds(sessionIds: readonly number[]): Promise<number[]>;
}

export function createPostgresSessionActivity(db: Database): SessionActivityReader {
  return {
    async activeSessionIds(sessionIds) {
      if (sessionIds.length === 0) return [];
      const result = await db.execute<{ id: number }>(sql`
        SELECT id FROM auth.sessions
        WHERE id = ANY(${`{${sessionIds.join(',')}}`}::int[])
          AND revoked_at IS NULL AND expires_at > now()
        ORDER BY id
      `);
      return result.rows.map((row) => row.id);
    },
  };
}
