-- Test fixture: the security-group structure as it is applied by hand on an existing core
-- database (written in plain DDL, the way the source script does it). Integration tests apply
-- it over migrations 0000-0001 and check that 0002_security_groups recognises it.
CREATE TABLE iam.security_groups (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  description text,
  is_active boolean NOT NULL DEFAULT true,
  created_by integer REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE iam.group_members (
  group_id integer NOT NULL REFERENCES iam.security_groups(id),
  user_id integer NOT NULL REFERENCES auth.users(id),
  assigned_by integer REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX group_members_user_idx ON iam.group_members(user_id);
CREATE TABLE iam.group_admins (
  group_id integer NOT NULL,
  user_id integer NOT NULL,
  assigned_by integer REFERENCES auth.users(id),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE,
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);
CREATE TABLE iam.group_roles (
  group_id integer NOT NULL REFERENCES iam.security_groups(id),
  role_id integer NOT NULL REFERENCES iam.roles(id),
  assigned_by integer REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, role_id)
);
CREATE INDEX group_roles_role_idx ON iam.group_roles(role_id);
CREATE TABLE iam.group_permissions (
  group_id integer NOT NULL REFERENCES iam.security_groups(id),
  permission_id integer NOT NULL REFERENCES iam.permissions(id),
  assigned_by integer REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, permission_id)
);
CREATE INDEX group_permissions_permission_idx ON iam.group_permissions(permission_id);
ALTER TABLE iam.roles ADD COLUMN group_id integer REFERENCES iam.security_groups(id);
CREATE INDEX roles_group_idx ON iam.roles(group_id);
ALTER TABLE iam.user_roles DROP CONSTRAINT user_roles_pkey;
ALTER TABLE iam.user_roles ADD COLUMN id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
ALTER TABLE iam.user_roles ADD COLUMN group_id integer;
ALTER TABLE iam.user_roles
  ADD CONSTRAINT user_roles_scope_unique UNIQUE NULLS NOT DISTINCT (user_id, role_id, group_id),
  ADD FOREIGN KEY (group_id, role_id) REFERENCES iam.group_roles(group_id, role_id) ON DELETE CASCADE,
  ADD FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE;
CREATE INDEX user_roles_group_idx ON iam.user_roles(group_id, role_id);
ALTER TABLE iam.user_permissions ALTER COLUMN user_id SET NOT NULL, ALTER COLUMN permission_id SET NOT NULL;
ALTER TABLE iam.user_permissions DROP CONSTRAINT user_permissions_pkey;
ALTER TABLE iam.user_permissions ADD COLUMN id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
ALTER TABLE iam.user_permissions ADD COLUMN group_id integer;
ALTER TABLE iam.user_permissions
  ADD CONSTRAINT user_permissions_scope_unique UNIQUE NULLS NOT DISTINCT (user_id, permission_id, group_id),
  ADD FOREIGN KEY (group_id, permission_id) REFERENCES iam.group_permissions(group_id, permission_id) ON DELETE CASCADE,
  ADD FOREIGN KEY (group_id, user_id) REFERENCES iam.group_members(group_id, user_id) ON DELETE CASCADE;
CREATE INDEX user_permissions_group_idx ON iam.user_permissions(group_id, permission_id);
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.security_groups FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE OR REPLACE FUNCTION iam.has_permission(p_user_id integer, p_code text)
RETURNS boolean LANGUAGE sql STABLE AS $$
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
$$;
CREATE FUNCTION iam.can_manage_group(p_user_id integer, p_group_id integer)
RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM iam.group_admins ga JOIN iam.security_groups g ON g.id=ga.group_id AND g.is_active
 JOIN auth.users u ON u.id=ga.user_id AND u.status='ACTIVE'
 WHERE ga.user_id=p_user_id AND ga.group_id=p_group_id AND ga.valid_from<=now() AND (ga.valid_until IS NULL OR ga.valid_until>now()));
$$;
