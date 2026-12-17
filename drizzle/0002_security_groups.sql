-- Security groups: optional, delegated administration (ADR-015).
--
-- Brings any core database to the same final model:
--  * a database that has no security groups yet is upgraded in place (rows and global
--    assignments are kept: existing assignments become global, group_id NULL);
--  * a database where the group structure was already applied by hand is recognised: every
--    column, type, constraint, index, trigger and function is compared with the expected
--    definition and left untouched when it matches.
-- Any difference (an object with the expected name but another definition) stops the migration
-- with SQLSTATE AL900 and the whole transaction rolls back: nothing is dropped or rewritten to
-- "fix" it. Review the difference by hand.
--
-- Session-local helpers (pg_temp); dropped at the end.
CREATE FUNCTION pg_temp.alexia_norm(p_text text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(p_text, '\s+', ' ', 'g'))
$$;--> statement-breakpoint

CREATE FUNCTION pg_temp.alexia_fail(p_detail text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Migration 0002_security_groups: %', p_detail
    USING ERRCODE = 'AL900',
          HINT = 'The database differs from the expected model. Nothing was changed; review the object by hand.';
END $$;--> statement-breakpoint

-- Column: added with p_add_ddl when missing (NULL = it must exist), otherwise compared.
CREATE FUNCTION pg_temp.alexia_column(
  p_table regclass, p_column text, p_type text, p_not_null boolean, p_default text,
  p_identity text, p_add_ddl text
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  found_type text; found_not_null boolean; found_identity text; found_default text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity::text,
         pg_get_expr(d.adbin, d.adrelid)
    INTO found_type, found_not_null, found_identity, found_default
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = p_table AND a.attname = p_column AND NOT a.attisdropped;
  IF NOT FOUND THEN
    IF p_add_ddl IS NULL THEN
      PERFORM pg_temp.alexia_fail(format('column %s.%s is missing', p_table, p_column));
    END IF;
    EXECUTE p_add_ddl;
    RETURN;
  END IF;
  IF found_type IS DISTINCT FROM p_type OR found_not_null IS DISTINCT FROM p_not_null
     OR found_identity IS DISTINCT FROM p_identity OR found_default IS DISTINCT FROM p_default THEN
    PERFORM pg_temp.alexia_fail(format(
      'column %s.%s is %s (not null %s, identity "%s", default %s); expected %s (not null %s, identity "%s", default %s)',
      p_table, p_column, found_type, found_not_null, found_identity, coalesce(found_default, 'none'),
      p_type, p_not_null, p_identity, coalesce(p_default, 'none')));
  END IF;
END $$;--> statement-breakpoint

-- Constraint (primary key, unique, foreign key, check): created when missing, otherwise compared.
CREATE FUNCTION pg_temp.alexia_constraint(
  p_table regclass, p_name text, p_definition text
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE found_definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO found_definition
  FROM pg_constraint WHERE conrelid = p_table AND conname = p_name;
  IF NOT FOUND THEN
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s', p_table, p_name, p_definition);
  ELSIF found_definition <> p_definition THEN
    PERFORM pg_temp.alexia_fail(format('constraint %s.%s is "%s"; expected "%s"',
      p_table, p_name, found_definition, p_definition));
  END IF;
END $$;--> statement-breakpoint

-- Index: created when missing, otherwise compared (pg_get_indexdef, without "CREATE ").
CREATE FUNCTION pg_temp.alexia_index(p_schema text, p_name text, p_definition text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE found_definition text;
BEGIN
  SELECT pg_get_indexdef(i.indexrelid) INTO found_definition
  FROM pg_index i WHERE i.indexrelid = to_regclass(format('%I.%I', p_schema, p_name));
  IF NOT FOUND THEN
    EXECUTE 'CREATE ' || p_definition;
  ELSIF found_definition <> 'CREATE ' || p_definition THEN
    PERFORM pg_temp.alexia_fail(format('index %s.%s is "%s"; expected "CREATE %s"',
      p_schema, p_name, found_definition, p_definition));
  END IF;
END $$;--> statement-breakpoint

-- Trigger: created when missing, otherwise compared (pg_get_triggerdef).
CREATE FUNCTION pg_temp.alexia_trigger(p_table regclass, p_name text, p_definition text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE found_definition text;
BEGIN
  SELECT pg_get_triggerdef(oid) INTO found_definition
  FROM pg_trigger WHERE tgrelid = p_table AND tgname = p_name AND NOT tgisinternal;
  IF NOT FOUND THEN
    EXECUTE p_definition;
  ELSIF found_definition <> p_definition THEN
    PERFORM pg_temp.alexia_fail(format('trigger %s on %s is "%s"; expected "%s"',
      p_name, p_table, found_definition, p_definition));
  END IF;
END $$;--> statement-breakpoint

-- Function: created when missing; replaced only when it still has one of the known previous
-- bodies (p_previous); left alone when it already has p_body; anything else stops.
CREATE FUNCTION pg_temp.alexia_function(
  p_signature text, p_header text, p_body text, p_previous text[] DEFAULT '{}'
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE found_body text; found_header text;
BEGIN
  SELECT p.prosrc, pg_get_function_result(p.oid) || ' ' || l.lanname || ' ' || p.provolatile::text
    INTO found_body, found_header
  FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
  WHERE p.oid = to_regprocedure(p_signature);
  IF NOT FOUND THEN
    EXECUTE format('CREATE FUNCTION %s AS %L', p_header, p_body);
  ELSIF pg_temp.alexia_norm(found_body) = pg_temp.alexia_norm(p_body) THEN
    RETURN;
  ELSIF pg_temp.alexia_norm(found_body) IN (SELECT pg_temp.alexia_norm(x) FROM unnest(p_previous) x) THEN
    EXECUTE format('CREATE OR REPLACE FUNCTION %s AS %L', p_header, p_body);
  ELSE
    PERFORM pg_temp.alexia_fail(format('function %s has a body this migration does not know (%s)',
      p_signature, found_header));
  END IF;
END $$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Tables

CREATE TABLE IF NOT EXISTS iam.security_groups (
    id integer GENERATED ALWAYS AS IDENTITY,
    code text NOT NULL,
    name text NOT NULL,
    description text,
    is_active boolean NOT NULL DEFAULT true,
    created_by integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.security_groups', 'id', 'integer', true, NULL, 'a', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'code', 'text', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'name', 'text', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'description', 'text', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'is_active', 'boolean', true, 'true', '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'created_by', 'integer', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'created_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_column('iam.security_groups', 'updated_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_constraint('iam.security_groups', 'security_groups_pkey', 'PRIMARY KEY (id)');
  PERFORM pg_temp.alexia_constraint('iam.security_groups', 'security_groups_code_key', 'UNIQUE (code)');
  PERFORM pg_temp.alexia_constraint('iam.security_groups', 'security_groups_created_by_fkey',
    'FOREIGN KEY (created_by) REFERENCES auth.users(id)');
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS iam.group_members (
    group_id integer NOT NULL,
    user_id integer NOT NULL,
    assigned_by integer,
    created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.group_members', 'group_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_members', 'user_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_members', 'assigned_by', 'integer', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_members', 'created_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_constraint('iam.group_members', 'group_members_pkey', 'PRIMARY KEY (group_id, user_id)');
  PERFORM pg_temp.alexia_constraint('iam.group_members', 'group_members_group_id_fkey',
    'FOREIGN KEY (group_id) REFERENCES iam.security_groups(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_members', 'group_members_user_id_fkey',
    'FOREIGN KEY (user_id) REFERENCES auth.users(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_members', 'group_members_assigned_by_fkey',
    'FOREIGN KEY (assigned_by) REFERENCES auth.users(id)');
  PERFORM pg_temp.alexia_index('iam', 'group_members_user_idx',
    'INDEX group_members_user_idx ON iam.group_members USING btree (user_id)');
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS iam.group_admins (
    group_id integer NOT NULL,
    user_id integer NOT NULL,
    assigned_by integer,
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.group_admins', 'group_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_admins', 'user_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_admins', 'assigned_by', 'integer', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_admins', 'valid_from', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_admins', 'valid_until', 'timestamp with time zone', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_admins', 'created_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_constraint('iam.group_admins', 'group_admins_pkey', 'PRIMARY KEY (group_id, user_id)');
  PERFORM pg_temp.alexia_constraint('iam.group_admins', 'group_admins_check',
    'CHECK (((valid_until IS NULL) OR (valid_until > valid_from)))');
  PERFORM pg_temp.alexia_constraint('iam.group_admins', 'group_admins_group_id_user_id_fkey',
    'FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE');
  PERFORM pg_temp.alexia_constraint('iam.group_admins', 'group_admins_assigned_by_fkey',
    'FOREIGN KEY (assigned_by) REFERENCES auth.users(id)');
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS iam.group_roles (
    group_id integer NOT NULL,
    role_id integer NOT NULL,
    assigned_by integer,
    created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.group_roles', 'group_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_roles', 'role_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_roles', 'assigned_by', 'integer', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_roles', 'created_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_constraint('iam.group_roles', 'group_roles_pkey', 'PRIMARY KEY (group_id, role_id)');
  PERFORM pg_temp.alexia_constraint('iam.group_roles', 'group_roles_group_id_fkey',
    'FOREIGN KEY (group_id) REFERENCES iam.security_groups(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_roles', 'group_roles_role_id_fkey',
    'FOREIGN KEY (role_id) REFERENCES iam.roles(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_roles', 'group_roles_assigned_by_fkey',
    'FOREIGN KEY (assigned_by) REFERENCES auth.users(id)');
  PERFORM pg_temp.alexia_index('iam', 'group_roles_role_idx',
    'INDEX group_roles_role_idx ON iam.group_roles USING btree (role_id)');
END $$;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS iam.group_permissions (
    group_id integer NOT NULL,
    permission_id integer NOT NULL,
    assigned_by integer,
    created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.group_permissions', 'group_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_permissions', 'permission_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_permissions', 'assigned_by', 'integer', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.group_permissions', 'created_at', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_constraint('iam.group_permissions', 'group_permissions_pkey',
    'PRIMARY KEY (group_id, permission_id)');
  PERFORM pg_temp.alexia_constraint('iam.group_permissions', 'group_permissions_group_id_fkey',
    'FOREIGN KEY (group_id) REFERENCES iam.security_groups(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_permissions', 'group_permissions_permission_id_fkey',
    'FOREIGN KEY (permission_id) REFERENCES iam.permissions(id)');
  PERFORM pg_temp.alexia_constraint('iam.group_permissions', 'group_permissions_assigned_by_fkey',
    'FOREIGN KEY (assigned_by) REFERENCES auth.users(id)');
  PERFORM pg_temp.alexia_index('iam', 'group_permissions_permission_idx',
    'INDEX group_permissions_permission_idx ON iam.group_permissions USING btree (permission_id)');
END $$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Existing tables. A role with group_id is a custom role of that group; an assignment with
-- group_id NULL is global, with group_id it belongs to that group.

DO $$
BEGIN
  PERFORM pg_temp.alexia_column('iam.roles', 'group_id', 'integer', false, NULL, '',
    'ALTER TABLE iam.roles ADD COLUMN group_id integer');
  PERFORM pg_temp.alexia_constraint('iam.roles', 'roles_group_id_fkey',
    'FOREIGN KEY (group_id) REFERENCES iam.security_groups(id)');
  PERFORM pg_temp.alexia_index('iam', 'roles_group_idx',
    'INDEX roles_group_idx ON iam.roles USING btree (group_id)');
END $$;--> statement-breakpoint

-- Assignments get their own id; uniqueness moves to (user, role|permission, group) with NULLS
-- NOT DISTINCT, so there is at most one global row (group_id NULL) per user and role/permission.
-- The previous primary key (user_id, role_id) guarantees the existing rows already satisfy it.
DO $$
DECLARE previous_key text;
BEGIN
  PERFORM pg_temp.alexia_column('iam.user_roles', 'id', 'integer', true, NULL, 'a',
    'ALTER TABLE iam.user_roles ADD COLUMN id integer GENERATED ALWAYS AS IDENTITY');
  PERFORM pg_temp.alexia_column('iam.user_roles', 'group_id', 'integer', false, NULL, '',
    'ALTER TABLE iam.user_roles ADD COLUMN group_id integer');
  SELECT pg_get_constraintdef(oid) INTO previous_key
  FROM pg_constraint WHERE conrelid = 'iam.user_roles'::regclass AND conname = 'user_roles_pkey';
  IF previous_key = 'PRIMARY KEY (user_id, role_id)' THEN
    ALTER TABLE iam.user_roles ALTER COLUMN user_id SET NOT NULL, ALTER COLUMN role_id SET NOT NULL;
    ALTER TABLE iam.user_roles DROP CONSTRAINT user_roles_pkey;
  END IF;
  PERFORM pg_temp.alexia_constraint('iam.user_roles', 'user_roles_pkey', 'PRIMARY KEY (id)');
  PERFORM pg_temp.alexia_constraint('iam.user_roles', 'user_roles_scope_unique',
    'UNIQUE NULLS NOT DISTINCT (user_id, role_id, group_id)');
  PERFORM pg_temp.alexia_constraint('iam.user_roles', 'user_roles_group_id_role_id_fkey',
    'FOREIGN KEY (group_id, role_id) REFERENCES iam.group_roles(group_id, role_id) ON DELETE CASCADE');
  PERFORM pg_temp.alexia_constraint('iam.user_roles', 'user_roles_group_id_user_id_fkey',
    'FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE');
  PERFORM pg_temp.alexia_column('iam.user_roles', 'user_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_roles', 'role_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_roles', 'valid_from', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_roles', 'valid_until', 'timestamp with time zone', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_index('iam', 'user_roles_group_idx',
    'INDEX user_roles_group_idx ON iam.user_roles USING btree (group_id, role_id)');
END $$;--> statement-breakpoint

DO $$
DECLARE previous_key text;
BEGIN
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'id', 'integer', true, NULL, 'a',
    'ALTER TABLE iam.user_permissions ADD COLUMN id integer GENERATED ALWAYS AS IDENTITY');
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'group_id', 'integer', false, NULL, '',
    'ALTER TABLE iam.user_permissions ADD COLUMN group_id integer');
  SELECT pg_get_constraintdef(oid) INTO previous_key
  FROM pg_constraint WHERE conrelid = 'iam.user_permissions'::regclass AND conname = 'user_permissions_pkey';
  IF previous_key = 'PRIMARY KEY (user_id, permission_id)' THEN
    -- The key made both columns NOT NULL; keep it explicit before replacing the key.
    ALTER TABLE iam.user_permissions
      ALTER COLUMN user_id SET NOT NULL, ALTER COLUMN permission_id SET NOT NULL;
    ALTER TABLE iam.user_permissions DROP CONSTRAINT user_permissions_pkey;
  END IF;
  PERFORM pg_temp.alexia_constraint('iam.user_permissions', 'user_permissions_pkey', 'PRIMARY KEY (id)');
  PERFORM pg_temp.alexia_constraint('iam.user_permissions', 'user_permissions_scope_unique',
    'UNIQUE NULLS NOT DISTINCT (user_id, permission_id, group_id)');
  PERFORM pg_temp.alexia_constraint('iam.user_permissions', 'user_permissions_group_id_permission_id_fkey',
    'FOREIGN KEY (group_id, permission_id) REFERENCES iam.group_permissions(group_id, permission_id) ON DELETE CASCADE');
  PERFORM pg_temp.alexia_constraint('iam.user_permissions', 'user_permissions_group_id_user_id_fkey',
    'FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE');
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'user_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'permission_id', 'integer', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'effect', 'text', true, NULL, '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'valid_from', 'timestamp with time zone', true, 'now()', '', NULL);
  PERFORM pg_temp.alexia_column('iam.user_permissions', 'valid_until', 'timestamp with time zone', false, NULL, '', NULL);
  PERFORM pg_temp.alexia_index('iam', 'user_permissions_group_idx',
    'INDEX user_permissions_group_idx ON iam.user_permissions USING btree (group_id, permission_id)');
END $$;--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_trigger('iam.security_groups', 'touch_updated_at',
    'CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.security_groups FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at()');
END $$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Permission resolution (single source of truth). has_permission replaces the baseline version;
-- group grants count only from an active group the person belongs to, within the group catalog,
-- never for admin.* permissions or system roles. A current DENY wins everywhere.

SELECT pg_temp.alexia_function(
  'iam.has_permission(integer,text)',
  'iam.has_permission(p_user_id integer, p_code text) RETURNS boolean LANGUAGE sql STABLE',
  $body$
WITH RECURSIVE target AS (
 SELECT p.id,p.module_id,p.code FROM iam.permissions p WHERE p.code=p_code AND p.is_active
), ancestors AS (
 SELECT m.id,m.parent_id,m.is_active FROM config.modules m JOIN target t ON t.module_id=m.id
 UNION SELECT m.id,m.parent_id,m.is_active FROM config.modules m JOIN ancestors a ON m.id=a.parent_id
), overrides AS (
 SELECT up.effect FROM iam.user_permissions up JOIN target t ON t.id=up.permission_id
 WHERE up.user_id=p_user_id AND up.valid_from<=now() AND (up.valid_until IS NULL OR up.valid_until>now())
 AND (up.group_id IS NULL OR (t.code NOT LIKE 'admin.%' AND EXISTS (
 SELECT 1 FROM iam.security_groups g JOIN iam.group_members gm ON gm.group_id=g.id AND gm.user_id=up.user_id
 JOIN iam.group_permissions gp ON gp.group_id=g.id AND gp.permission_id=t.id WHERE g.id=up.group_id AND g.is_active)))
)
SELECT EXISTS(SELECT 1 FROM target)
 AND EXISTS(SELECT 1 FROM auth.users WHERE id=p_user_id AND status='ACTIVE')
 AND NOT EXISTS(SELECT 1 FROM ancestors WHERE NOT is_active)
 AND NOT EXISTS(SELECT 1 FROM overrides WHERE effect='DENY')
 AND (EXISTS(SELECT 1 FROM overrides WHERE effect='ALLOW') OR EXISTS(
 SELECT 1 FROM iam.user_roles ur JOIN iam.roles r ON r.id=ur.role_id AND r.is_active
 JOIN iam.role_permissions rp ON rp.role_id=r.id JOIN target t ON t.id=rp.permission_id
 WHERE ur.user_id=p_user_id AND ur.valid_from<=now() AND (ur.valid_until IS NULL OR ur.valid_until>now())
 AND ((ur.group_id IS NULL AND r.group_id IS NULL) OR (ur.group_id IS NOT NULL AND NOT r.is_system AND t.code NOT LIKE 'admin.%'
 AND (r.group_id IS NULL OR r.group_id=ur.group_id) AND EXISTS(
 SELECT 1 FROM iam.security_groups g JOIN iam.group_members gm ON gm.group_id=g.id AND gm.user_id=ur.user_id
 JOIN iam.group_roles gr ON gr.group_id=g.id AND gr.role_id=r.id
 JOIN iam.group_permissions gp ON gp.group_id=g.id AND gp.permission_id=t.id WHERE g.id=ur.group_id AND g.is_active)))
 ));
$body$,
  ARRAY[$prev$
WITH RECURSIVE target AS (
 SELECT p.id,p.module_id FROM iam.permissions p WHERE p.code=p_code AND p.is_active
), ancestors AS (
 SELECT m.id,m.parent_id,m.is_active FROM config.modules m JOIN target t ON t.module_id=m.id
 UNION SELECT m.id,m.parent_id,m.is_active FROM config.modules m JOIN ancestors a ON m.id=a.parent_id
), overrides AS (
 SELECT up.effect FROM iam.user_permissions up JOIN target t ON t.id=up.permission_id
 WHERE up.user_id=p_user_id AND up.valid_from<=now() AND (up.valid_until IS NULL OR up.valid_until>now())
)
SELECT EXISTS (SELECT 1 FROM target)
 AND EXISTS (SELECT 1 FROM auth.users WHERE id=p_user_id AND status='ACTIVE')
 AND NOT EXISTS (SELECT 1 FROM ancestors WHERE NOT is_active)
 AND NOT EXISTS (SELECT 1 FROM overrides WHERE effect='DENY')
 AND (EXISTS (SELECT 1 FROM overrides WHERE effect='ALLOW') OR EXISTS (
 SELECT 1 FROM iam.user_roles ur
 JOIN iam.roles r ON r.id=ur.role_id AND r.is_active
 JOIN iam.role_permissions rp ON rp.role_id=r.id JOIN target t ON t.id=rp.permission_id
 WHERE ur.user_id=p_user_id AND ur.valid_from<=now() AND (ur.valid_until IS NULL OR ur.valid_until>now())
 ));
$prev$]
);--> statement-breakpoint

SELECT pg_temp.alexia_function(
  'iam.can_manage_group(integer,integer)',
  'iam.can_manage_group(p_user_id integer, p_group_id integer) RETURNS boolean LANGUAGE sql STABLE',
  $body$
 SELECT EXISTS(SELECT 1 FROM iam.group_admins ga JOIN iam.security_groups g ON g.id=ga.group_id AND g.is_active
 JOIN auth.users u ON u.id=ga.user_id AND u.status='ACTIVE'
 WHERE ga.user_id=p_user_id AND ga.group_id=p_group_id AND ga.valid_from<=now() AND (ga.valid_until IS NULL OR ga.valid_until>now()));
$body$
);--> statement-breakpoint

-- Every effective permission of a person in one call. It does not resolve anything by itself:
-- it asks has_permission for each active permission, so both always agree.
SELECT pg_temp.alexia_function(
  'iam.get_effective_permissions(integer)',
  'iam.get_effective_permissions(p_user_id integer) RETURNS SETOF text LANGUAGE sql STABLE',
  $body$
 SELECT p.code FROM iam.permissions p
 WHERE p.is_active AND EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p_user_id AND u.status='ACTIVE')
 AND iam.has_permission(p_user_id, p.code)
 ORDER BY p.code;
$body$
);--> statement-breakpoint

-- Global administrator: an ACTIVE person with a current global assignment (group_id NULL) of the
-- protected, active, global role "administrator". Holding admin.* permissions is not enough.
SELECT pg_temp.alexia_function(
  'iam.is_global_administrator(integer)',
  'iam.is_global_administrator(p_user_id integer) RETURNS boolean LANGUAGE sql STABLE',
  $body$
 SELECT EXISTS(SELECT 1 FROM iam.user_roles ur
 JOIN iam.roles r ON r.id=ur.role_id AND r.code='administrator' AND r.is_system AND r.is_active AND r.group_id IS NULL
 JOIN auth.users u ON u.id=ur.user_id AND u.status='ACTIVE'
 WHERE ur.user_id=p_user_id AND ur.group_id IS NULL
 AND ur.valid_from<=now() AND (ur.valid_until IS NULL OR ur.valid_until>now()));
$body$
);--> statement-breakpoint

-- Permanent global administrator: the same, through an assignment that never expires. Only these
-- count for the "at least one must remain" rule (keep_global_administrator), because a
-- time-limited assignment would lapse later without any change to block.
SELECT pg_temp.alexia_function(
  'iam.is_permanent_global_administrator(integer)',
  'iam.is_permanent_global_administrator(p_user_id integer) RETURNS boolean LANGUAGE sql STABLE',
  $body$
 SELECT EXISTS(SELECT 1 FROM iam.user_roles ur
 JOIN iam.roles r ON r.id=ur.role_id AND r.code='administrator' AND r.is_system AND r.is_active AND r.group_id IS NULL
 JOIN auth.users u ON u.id=ur.user_id AND u.status='ACTIVE'
 WHERE ur.user_id=p_user_id AND ur.group_id IS NULL
 AND ur.valid_from<=now() AND ur.valid_until IS NULL);
$body$
);--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Structural integrity (defense in depth). These triggers only keep the data coherent; deciding
-- who may change what stays in the backend. SQLSTATE AL002: assignment outside its scope.

SELECT pg_temp.alexia_function(
  'iam.check_user_role_scope()',
  'iam.check_user_role_scope() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
DECLARE role_row record;
BEGIN
  SELECT is_system, group_id INTO role_row FROM iam.roles WHERE id = NEW.role_id;
  IF role_row.is_system AND NEW.group_id IS NOT NULL THEN
    RAISE EXCEPTION 'Protected role % can only be assigned globally', NEW.role_id USING ERRCODE = 'AL002';
  END IF;
  IF role_row.group_id IS NOT NULL AND NEW.group_id IS DISTINCT FROM role_row.group_id THEN
    RAISE EXCEPTION 'Role % belongs to group % and can only be assigned there', NEW.role_id, role_row.group_id
      USING ERRCODE = 'AL002';
  END IF;
  RETURN NEW;
END
$body$
);--> statement-breakpoint

SELECT pg_temp.alexia_function(
  'iam.check_group_role_scope()',
  'iam.check_group_role_scope() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
DECLARE role_row record;
BEGIN
  SELECT is_system, group_id INTO role_row FROM iam.roles WHERE id = NEW.role_id;
  IF role_row.is_system THEN
    RAISE EXCEPTION 'Protected role % cannot be authorized for a group', NEW.role_id USING ERRCODE = 'AL002';
  END IF;
  IF role_row.group_id IS NOT NULL AND role_row.group_id <> NEW.group_id THEN
    RAISE EXCEPTION 'Role % belongs to group %', NEW.role_id, role_row.group_id USING ERRCODE = 'AL002';
  END IF;
  RETURN NEW;
END
$body$
);--> statement-breakpoint

SELECT pg_temp.alexia_function(
  'iam.check_role_permission_scope()',
  'iam.check_role_permission_scope() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
DECLARE role_group integer;
BEGIN
  SELECT group_id INTO role_group FROM iam.roles WHERE id = NEW.role_id;
  IF role_group IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM iam.group_permissions gp JOIN iam.permissions p ON p.id = gp.permission_id
    WHERE gp.group_id = role_group AND gp.permission_id = NEW.permission_id AND p.code NOT LIKE 'admin.%'
  ) THEN
    RAISE EXCEPTION 'Permission % is not authorized for group %', NEW.permission_id, role_group
      USING ERRCODE = 'AL002';
  END IF;
  RETURN NEW;
END
$body$
);--> statement-breakpoint

SELECT pg_temp.alexia_function(
  'iam.check_role_scope()',
  'iam.check_role_scope() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
BEGIN
  IF NEW.is_system AND NEW.group_id IS NOT NULL THEN
    RAISE EXCEPTION 'A protected role cannot belong to a group' USING ERRCODE = 'AL002';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.group_id IS DISTINCT FROM NEW.group_id THEN
    RAISE EXCEPTION 'The group of role % cannot change', NEW.id USING ERRCODE = 'AL002';
  END IF;
  RETURN NEW;
END
$body$
);--> statement-breakpoint

-- The group code may prefix the codes of its custom roles, so it never changes (AL003).
SELECT pg_temp.alexia_function(
  'iam.keep_security_group_code()',
  'iam.keep_security_group_code() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
BEGIN
  IF NEW.code IS DISTINCT FROM OLD.code THEN
    RAISE EXCEPTION 'The code of security group % cannot change', OLD.id USING ERRCODE = 'AL003';
  END IF;
  RETURN NEW;
END
$body$
);--> statement-breakpoint

-- Lock order for the rule below: every statement that may change who is a global administrator
-- takes this advisory lock BEFORE it locks any row, so the commit-time check (which locks the
-- administrator rows) can never wait for a transaction that is itself waiting for the lock.
SELECT pg_temp.alexia_function(
  'iam.lock_global_administrators()',
  'iam.lock_global_administrators() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('iam.global_administrators'));
  RETURN NULL;
END
$body$
);--> statement-breakpoint

-- At least one ACTIVE global administrator whose assignment never expires must remain (AL001).
-- Deferred to commit and serialized with an advisory lock, so two concurrent changes cannot
-- each remove "another" administrator. It runs only when the changed row concerned the
-- administrator role, so a database still waiting for its first administrator is not blocked.
SELECT pg_temp.alexia_function(
  'iam.keep_global_administrator()',
  'iam.keep_global_administrator() RETURNS trigger LANGUAGE plpgsql VOLATILE',
  $body$
DECLARE concerned boolean;
BEGIN
  IF TG_TABLE_NAME = 'user_roles' THEN
    concerned := OLD.group_id IS NULL AND EXISTS (
      SELECT 1 FROM iam.roles r WHERE r.id = OLD.role_id AND r.code = 'administrator' AND r.is_system);
  ELSIF TG_TABLE_NAME = 'users' THEN
    concerned := OLD.status = 'ACTIVE' AND NEW.status <> 'ACTIVE' AND EXISTS (
      SELECT 1 FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
      WHERE ur.user_id = OLD.id AND ur.group_id IS NULL AND r.code = 'administrator' AND r.is_system);
  ELSE
    concerned := OLD.code = 'administrator' AND OLD.is_system;
  END IF;
  IF NOT concerned THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('iam.global_administrators'));
  -- Lock every row the answer depends on. In READ COMMITTED the lock reads their latest committed
  -- version. In REPEATABLE READ or SERIALIZABLE, a row that a transaction committed after this
  -- one's snapshot raises 40001 (retryable) instead of letting a stale snapshot approve the change.
  PERFORM 1 FROM iam.user_roles ur
    JOIN iam.roles r ON r.id = ur.role_id AND r.code = 'administrator' AND r.is_system
      AND r.group_id IS NULL
    JOIN auth.users u ON u.id = ur.user_id
    WHERE ur.group_id IS NULL
    FOR SHARE OF ur, r, u;
  IF NOT EXISTS (
    SELECT 1 FROM iam.user_roles ur
    JOIN iam.roles r ON r.id = ur.role_id AND r.code = 'administrator' AND r.is_system
      AND r.is_active AND r.group_id IS NULL
    JOIN auth.users u ON u.id = ur.user_id AND u.status = 'ACTIVE'
    WHERE ur.group_id IS NULL AND ur.valid_from <= now() AND ur.valid_until IS NULL
  ) THEN
    RAISE EXCEPTION 'At least one active global administrator must remain' USING ERRCODE = 'AL001';
  END IF;
  RETURN NULL;
END
$body$
);--> statement-breakpoint

-- Existing rows must already satisfy the new rules: the triggers do not check them.
DO $$
DECLARE broken bigint;
BEGIN
  SELECT count(*) INTO broken FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
  WHERE (r.is_system AND ur.group_id IS NOT NULL)
     OR (r.group_id IS NOT NULL AND ur.group_id IS DISTINCT FROM r.group_id);
  IF broken > 0 THEN
    PERFORM pg_temp.alexia_fail(format('%s user_roles rows assign a role outside its scope', broken));
  END IF;
  SELECT count(*) INTO broken FROM iam.group_roles gr JOIN iam.roles r ON r.id = gr.role_id
  WHERE r.is_system OR (r.group_id IS NOT NULL AND r.group_id <> gr.group_id);
  IF broken > 0 THEN
    PERFORM pg_temp.alexia_fail(format('%s group_roles rows authorize a protected or foreign role', broken));
  END IF;
  SELECT count(*) INTO broken FROM iam.role_permissions rp JOIN iam.roles r ON r.id = rp.role_id
  JOIN iam.permissions p ON p.id = rp.permission_id
  WHERE r.group_id IS NOT NULL AND (p.code LIKE 'admin.%' OR NOT EXISTS (
    SELECT 1 FROM iam.group_permissions gp WHERE gp.group_id = r.group_id AND gp.permission_id = rp.permission_id));
  IF broken > 0 THEN
    PERFORM pg_temp.alexia_fail(format('%s role_permissions rows give a custom role a permission outside its group', broken));
  END IF;
  SELECT count(*) INTO broken FROM iam.roles WHERE is_system AND group_id IS NOT NULL;
  IF broken > 0 THEN
    PERFORM pg_temp.alexia_fail(format('%s protected roles belong to a group', broken));
  END IF;
END $$;--> statement-breakpoint

DO $$
BEGIN
  PERFORM pg_temp.alexia_trigger('iam.user_roles', 'check_scope',
    'CREATE TRIGGER check_scope BEFORE INSERT OR UPDATE OF role_id, group_id ON iam.user_roles FOR EACH ROW EXECUTE FUNCTION iam.check_user_role_scope()');
  PERFORM pg_temp.alexia_trigger('iam.group_roles', 'check_scope',
    'CREATE TRIGGER check_scope BEFORE INSERT OR UPDATE ON iam.group_roles FOR EACH ROW EXECUTE FUNCTION iam.check_group_role_scope()');
  PERFORM pg_temp.alexia_trigger('iam.role_permissions', 'check_scope',
    'CREATE TRIGGER check_scope BEFORE INSERT OR UPDATE ON iam.role_permissions FOR EACH ROW EXECUTE FUNCTION iam.check_role_permission_scope()');
  PERFORM pg_temp.alexia_trigger('iam.roles', 'check_scope',
    'CREATE TRIGGER check_scope BEFORE INSERT OR UPDATE ON iam.roles FOR EACH ROW EXECUTE FUNCTION iam.check_role_scope()');
  PERFORM pg_temp.alexia_trigger('iam.security_groups', 'keep_code',
    'CREATE TRIGGER keep_code BEFORE UPDATE OF code ON iam.security_groups FOR EACH ROW EXECUTE FUNCTION iam.keep_security_group_code()');
  PERFORM pg_temp.alexia_trigger('iam.user_roles', 'lock_global_administrators',
    'CREATE TRIGGER lock_global_administrators BEFORE DELETE OR UPDATE ON iam.user_roles FOR EACH STATEMENT EXECUTE FUNCTION iam.lock_global_administrators()');
  PERFORM pg_temp.alexia_trigger('auth.users', 'lock_global_administrators',
    'CREATE TRIGGER lock_global_administrators BEFORE UPDATE OF status ON auth.users FOR EACH STATEMENT EXECUTE FUNCTION iam.lock_global_administrators()');
  PERFORM pg_temp.alexia_trigger('iam.roles', 'lock_global_administrators',
    'CREATE TRIGGER lock_global_administrators BEFORE DELETE OR UPDATE ON iam.roles FOR EACH STATEMENT EXECUTE FUNCTION iam.lock_global_administrators()');
  PERFORM pg_temp.alexia_trigger('iam.user_roles', 'keep_global_administrator',
    'CREATE CONSTRAINT TRIGGER keep_global_administrator AFTER DELETE OR UPDATE ON iam.user_roles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iam.keep_global_administrator()');
  PERFORM pg_temp.alexia_trigger('auth.users', 'keep_global_administrator',
    'CREATE CONSTRAINT TRIGGER keep_global_administrator AFTER UPDATE OF status ON auth.users DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iam.keep_global_administrator()');
  PERFORM pg_temp.alexia_trigger('iam.roles', 'keep_global_administrator',
    'CREATE CONSTRAINT TRIGGER keep_global_administrator AFTER DELETE OR UPDATE ON iam.roles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION iam.keep_global_administrator()');
END $$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Security groups screen: hidden until its frontend exists (phase 3). Its permissions are
-- administrative (admin.*), so they come only from global roles, never from a group.
INSERT INTO config.modules (parent_id, code, name, type, route, icon, sort_order, is_visible, is_system)
SELECT m.id, 'admin.security_groups', 'Grupos de seguridad', 'PAGE', '/admin/security-groups', 'Group', 35, false, true
FROM config.modules m WHERE m.code = 'admin'
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint

INSERT INTO iam.permissions (module_id, code, name, action, is_system)
SELECT m.id, m.code || '.' || v.action, v.name, v.action, true
FROM config.modules m CROSS JOIN (VALUES
  ('access', 'Acceder'), ('read', 'Consultar'), ('manage', 'Administrar'),
  ('delegate', 'Designar administradores delegados')
) v(action, name)
WHERE m.code = 'admin.security_groups'
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint

INSERT INTO iam.role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM iam.roles r CROSS JOIN iam.permissions p
WHERE r.code = 'administrator' AND r.is_system AND r.group_id IS NULL
  AND p.code LIKE 'admin.security_groups.%'
ON CONFLICT DO NOTHING;--> statement-breakpoint

DROP FUNCTION pg_temp.alexia_function(text, text, text, text[]);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_trigger(regclass, text, text);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_index(text, text, text);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_constraint(regclass, text, text);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_column(regclass, text, text, boolean, text, text, text);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_fail(text);--> statement-breakpoint
DROP FUNCTION pg_temp.alexia_norm(text);
