import { sql } from 'drizzle-orm';
import type { Database } from '../../../../shared/database/postgres.ts';
import { ConflictError } from '../../../../shared/errors/index.ts';
import type {
  AppModuleUpdate,
  ChangeContext,
  ModuleCatalogRepository,
  NewAppModule,
} from '../../application/ports/module-catalog-ports.ts';
import { isModuleIcon, MODULE_TYPES, type AppModule } from '../../domain/app-module.ts';

/**
 * `config.modules` has no Drizzle table on purpose: it comes from the baseline SQL and a Drizzle
 * definition would make `db:generate` try to create it again. Queries are parameterized `sql`.
 */

interface ModuleRow extends Record<string, unknown> {
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
  description: string | null;
  type: string;
  route: string | null;
  icon: string | null;
  sort_order: number;
  is_visible: boolean;
  is_active: boolean;
  is_system: boolean;
}

const COLUMNS = sql.raw(
  'id, parent_id, code, name, description, type, route, icon, sort_order, is_visible, is_active, is_system',
);
const ADMINISTRATOR_ROLE_CODE = 'administrator';
const ENTITY_TYPE = 'config.module';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toAppModule(row: ModuleRow): AppModule {
  const type = MODULE_TYPES.find((candidate) => candidate === row.type);
  // The table has a CHECK constraint, so anything else means the schema drifted.
  if (type === undefined) throw new Error(`Unknown module type in config.modules: ${row.type}`);
  return {
    id: row.id,
    parentId: row.parent_id,
    code: row.code,
    name: row.name,
    description: row.description,
    type,
    route: row.route,
    icon: row.icon !== null && isModuleIcon(row.icon) ? row.icon : null,
    sortOrder: row.sort_order,
    isVisible: row.is_visible,
    isActive: row.is_active,
    isSystem: row.is_system,
  };
}

/** The audited view of a module: no ids of other tables, nothing secret. */
const auditValues = (module: AppModule) => ({
  code: module.code,
  name: module.name,
  type: module.type,
  route: module.route,
  parentId: module.parentId,
  icon: module.icon,
  sortOrder: module.sortOrder,
  isVisible: module.isVisible,
  isActive: module.isActive,
});

function pgErrorCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Constraint and concurrency failures become a 409; everything else stays a 500. */
function translate(error: unknown): never {
  const code = pgErrorCode(error);
  if (code === '23505') {
    throw new ConflictError('MODULE_ALREADY_EXISTS', 'Another module already uses that route.', {
      cause: error,
    });
  }
  // 40001 serialization failure / 40P01 deadlock / P0001 hierarchy trigger (parent, cycle).
  if (code === '40001' || code === '40P01' || code === 'P0001') {
    throw new ConflictError(
      'MODULE_CONCURRENT_CHANGE',
      'The catalog changed while saving. Reload and try again.',
      { cause: error },
    );
  }
  throw error;
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

async function audit(
  tx: Transaction,
  context: ChangeContext,
  event: {
    action: string;
    entityId: string;
    oldValues: object | null;
    newValues: object | null;
  },
) {
  const requestId =
    context.requestId !== null && UUID.test(context.requestId) ? context.requestId : null;
  await tx.execute(sql`
    INSERT INTO audit.events (actor_user_id, action, entity_type, entity_id, old_values, new_values,
                              ip_address, request_id)
    VALUES (${context.actorUserId}, ${event.action}, ${ENTITY_TYPE}, ${event.entityId},
            ${event.oldValues === null ? null : JSON.stringify(event.oldValues)}::jsonb,
            ${event.newValues === null ? null : JSON.stringify(event.newValues)}::jsonb,
            ${context.ipAddress}::inet, ${requestId}::uuid)
  `);
}

async function selectModule(tx: Transaction, id: string): Promise<AppModule | null> {
  const result = await tx.execute<ModuleRow>(
    sql`SELECT ${COLUMNS} FROM config.modules WHERE id = ${id} FOR UPDATE`,
  );
  const row = result.rows[0];
  return row === undefined ? null : toAppModule(row);
}

export function createPostgresModuleCatalogRepository(db: Database): ModuleCatalogRepository {
  const serializable = <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    db.transaction(work, { isolationLevel: 'serializable' }).catch(translate);

  return {
    async listAll() {
      const result = await db.execute<ModuleRow>(sql`SELECT ${COLUMNS} FROM config.modules`);
      return result.rows.map(toAppModule);
    },

    create: (module: NewAppModule, context) =>
      serializable(async (tx) => {
        const inserted = await tx.execute<ModuleRow>(sql`
          INSERT INTO config.modules (parent_id, code, name, description, type, route, icon,
                                      sort_order, is_visible, is_active, is_system)
          VALUES (${module.parentId}, ${module.code}, ${module.name}, ${module.description},
                  ${module.type}, ${module.route}, ${module.icon}, ${module.sortOrder},
                  ${module.isVisible}, ${module.isActive}, false)
          RETURNING ${COLUMNS}
        `);
        const row = inserted.rows[0];
        if (row === undefined) throw new Error('INSERT ... RETURNING returned no row');
        const created = toAppModule(row);

        if (created.type === 'PAGE') {
          await tx.execute(sql`
            WITH permission AS (
              INSERT INTO iam.permissions (module_id, code, name, action, is_system)
              VALUES (${created.id}, ${`${created.code}.access`}, 'Acceder', 'access', false)
              RETURNING id
            )
            INSERT INTO iam.role_permissions (role_id, permission_id, assigned_by)
            SELECT r.id, permission.id, ${context.actorUserId}
            FROM iam.roles r CROSS JOIN permission
            WHERE r.code = ${ADMINISTRATOR_ROLE_CODE}
          `);
        }
        await audit(tx, context, {
          action: 'module.created',
          entityId: created.id,
          oldValues: null,
          newValues: auditValues(created),
        });
        return created;
      }),

    update: (id, changes: AppModuleUpdate, context) =>
      serializable(async (tx) => {
        const before = await selectModule(tx, id);
        if (before === null) return null;

        await tx.execute(sql`
          UPDATE config.modules
          SET parent_id = ${changes.parentId}, name = ${changes.name},
              description = ${changes.description}, icon = ${changes.icon},
              sort_order = ${changes.sortOrder}, is_visible = ${changes.isVisible},
              is_active = ${changes.isActive}
          WHERE id = ${id}
        `);

        const change = changes.codeChange;
        if (change !== null) {
          // The module and its descendants: same code, or the code followed by a dot.
          const prefixLength = change.from.length;
          const subtree = sql`(code = ${change.from} OR starts_with(code, ${`${change.from}.`}))`;
          await tx.execute(sql`
            UPDATE iam.permissions
            SET code = ${change.to} || substr(code, ${prefixLength + 1})
            WHERE module_id IN (SELECT id FROM config.modules WHERE ${subtree})
          `);
          await tx.execute(sql`
            UPDATE config.modules
            SET code = ${change.to} || substr(code, ${prefixLength + 1}),
                route = CASE WHEN type = 'PAGE'
                  THEN '/' || replace(${change.to} || substr(code, ${prefixLength + 1}), '.', '/')
                  ELSE NULL END
            WHERE ${subtree}
          `);
        }

        const after = await selectModule(tx, id);
        if (after === null) throw new Error('Module vanished inside its own transaction');
        await audit(tx, context, {
          action: 'module.updated',
          entityId: id,
          oldValues: auditValues(before),
          newValues: auditValues(after),
        });
        return after;
      }),

    remove: (id, context) =>
      serializable(async (tx) => {
        const before = await selectModule(tx, id);
        if (before === null) return false;

        const permissions = sql`(SELECT id FROM iam.permissions WHERE module_id = ${id})`;
        await tx.execute(
          sql`DELETE FROM iam.role_permissions WHERE permission_id IN ${permissions}`,
        );
        await tx.execute(
          sql`DELETE FROM iam.user_permissions WHERE permission_id IN ${permissions}`,
        );
        await tx.execute(sql`DELETE FROM iam.permissions WHERE module_id = ${id}`);
        await tx.execute(sql`DELETE FROM config.modules WHERE id = ${id}`);
        await audit(tx, context, {
          action: 'module.deleted',
          entityId: id,
          oldValues: auditValues(before),
          newValues: null,
        });
        return true;
      }),
  };
}
