import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Drizzle mapping of the `auth` tables the auth module uses. The tables themselves are created
 * by the baseline migration (drizzle/0000_core_baseline.sql); keep these definitions in step with
 * it. ORM types never leave the infrastructure layer.
 */
export const authSchema = pgSchema('auth');
export const auditSchema = pgSchema('audit');

const timestamps = {
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
};

export const users = authSchema.table('users', {
  id: uuid()
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  username: text().notNull(),
  email: text().notNull(),
  firstName: text().notNull(),
  lastName: text().notNull(),
  status: text().notNull().default('PENDING'),
  emailVerifiedAt: timestamp({ withTimezone: true }),
  lastLoginAt: timestamp({ withTimezone: true }),
  permissionsVersion: bigint({ mode: 'number' }).notNull().default(1),
  ...timestamps,
});

export const credentials = authSchema.table('credentials', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id),
  passwordHash: text().notNull(),
  failedAttempts: integer().notNull().default(0),
  lockedUntil: timestamp({ withTimezone: true }),
  mustChangePassword: boolean().notNull().default(false),
  passwordChangedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  ...timestamps,
});

export const sessions = authSchema.table(
  'sessions',
  {
    id: uuid()
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    /** SHA-256 of the opaque session token held in the browser cookie. */
    refreshTokenHash: text().notNull().unique(),
    tokenFamilyId: uuid()
      .notNull()
      .default(sql`gen_random_uuid()`),
    ipAddress: inet(),
    userAgent: text(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    lastActivityAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index('sessions_user').on(table.userId, table.expiresAt),
    index('sessions_family').on(table.tokenFamilyId),
  ],
);

export const authenticationEvents = auditSchema.table(
  'authentication_events',
  {
    id: uuid()
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid().references(() => users.id),
    sessionId: uuid().references(() => sessions.id),
    eventType: text().notNull(),
    ipAddress: inet(),
    userAgent: text(),
    failureReason: text(),
    metadata: jsonb(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('auth_events_user_date').on(table.userId, table.createdAt.desc())],
);
