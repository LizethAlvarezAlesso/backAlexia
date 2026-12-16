-- Baseline: Alexia administrative core (auth, iam, config, audit), taken verbatim from
-- alexia_postgresql_core.sql without its BEGIN/COMMIT (the migrator wraps it in a transaction).
-- Databases created from that script before this migration existed are registered as already
-- migrated with `pnpm db:baseline`. Never edit this file: add a new migration instead.

-- Alexia | Cascaron administrativo independiente | PostgreSQL 15+ | Ejecutar en una base vacia previamente creada.
-- No crea usuarios de aplicacion ni contrasenas. Ejecutar con rol de migraciones.
CREATE SCHEMA auth;
CREATE SCHEMA iam;
CREATE SCHEMA config;
CREATE SCHEMA audit;

CREATE TABLE auth.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username text NOT NULL,
    email text NOT NULL,
    first_name text NOT NULL,
    last_name text NOT NULL,
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','INACTIVE')),
    email_verified_at timestamptz,
    last_login_at timestamptz,
    permissions_version bigint NOT NULL DEFAULT 1 CHECK (permissions_version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth.credentials (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id),
    password_hash text NOT NULL,
    failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until timestamptz,
    must_change_password boolean NOT NULL DEFAULT false,
    password_changed_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth.sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    refresh_token_hash text NOT NULL UNIQUE,
    token_family_id uuid NOT NULL DEFAULT gen_random_uuid(),
    ip_address inet,
    user_agent text,
    expires_at timestamptz NOT NULL,
    last_activity_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth.password_reset_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    token_hash text NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE config.modules (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id uuid REFERENCES config.modules(id),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    description text,
    type text NOT NULL CHECK (type IN ('GROUP','PAGE')),
    route text UNIQUE,
    icon text,
    sort_order integer NOT NULL DEFAULT 0,
    is_visible boolean NOT NULL DEFAULT true,
    is_active boolean NOT NULL DEFAULT true,
    is_system boolean NOT NULL DEFAULT false,
    CHECK (parent_id IS DISTINCT FROM id),
    CHECK ((type='GROUP' AND route IS NULL) OR (type='PAGE' AND route LIKE '/%' AND route NOT LIKE '//%')),
    CHECK (type='GROUP' OR route IS NOT NULL),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iam.roles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code text NOT NULL,
    name text NOT NULL,
    description text,
    is_system boolean NOT NULL DEFAULT false,
    is_active boolean NOT NULL DEFAULT true,
    created_by uuid REFERENCES auth.users(id),
    UNIQUE (code),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iam.permissions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    module_id uuid NOT NULL REFERENCES config.modules(id),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    action text NOT NULL,
    description text,
    is_active boolean NOT NULL DEFAULT true,
    is_system boolean NOT NULL DEFAULT false,
    UNIQUE (module_id,action),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iam.role_permissions (
    role_id uuid REFERENCES iam.roles(id),
    permission_id uuid REFERENCES iam.permissions(id),
    assigned_by uuid REFERENCES auth.users(id),
    PRIMARY KEY (role_id,permission_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iam.user_roles (
    user_id uuid NOT NULL REFERENCES auth.users(id),
    role_id uuid NOT NULL REFERENCES iam.roles(id),
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_until timestamptz,
    assigned_by uuid REFERENCES auth.users(id),
    PRIMARY KEY (user_id,role_id),
    CHECK (valid_until IS NULL OR valid_until > valid_from),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE iam.user_permissions (
    user_id uuid REFERENCES auth.users(id),
    permission_id uuid REFERENCES iam.permissions(id),
    effect text NOT NULL CHECK (effect IN ('ALLOW','DENY')),
    reason text NOT NULL,
    valid_from timestamptz NOT NULL DEFAULT now(),
    valid_until timestamptz,
    assigned_by uuid REFERENCES auth.users(id),
    PRIMARY KEY (user_id,permission_id),
    CHECK (valid_until IS NULL OR valid_until > valid_from),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE config.settings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code text NOT NULL UNIQUE,
    name text NOT NULL,
    description text,
    data_type text NOT NULL CHECK (data_type IN ('string','number','boolean','object','array')),
    default_value jsonb NOT NULL,
    validation_schema jsonb,
    value jsonb,
    updated_by uuid REFERENCES auth.users(id),
    CHECK (value IS NULL OR jsonb_typeof(value)=data_type),
    is_active boolean NOT NULL DEFAULT true,
    CHECK (jsonb_typeof(default_value)=data_type),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE config.user_preferences (
    user_id uuid REFERENCES auth.users(id),
    code text NOT NULL,
    value jsonb NOT NULL,
    PRIMARY KEY (user_id,code),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit.events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_user_id uuid REFERENCES auth.users(id),
    action text NOT NULL,
    entity_type text NOT NULL,
    entity_id uuid,
    old_values jsonb,
    new_values jsonb,
    metadata jsonb,
    ip_address inet,
    request_id uuid,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit.authentication_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid REFERENCES auth.users(id),
    session_id uuid REFERENCES auth.sessions(id),
    event_type text NOT NULL,
    ip_address inet,
    user_agent text,
    failure_reason text,
    metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX users_username_ci ON auth.users(lower(username));
CREATE UNIQUE INDEX users_email_ci ON auth.users(lower(email));
CREATE INDEX modules_parent ON config.modules(parent_id,sort_order);
CREATE INDEX user_permissions_permission ON iam.user_permissions(permission_id);
CREATE INDEX user_roles_role ON iam.user_roles(role_id);
CREATE INDEX role_permissions_permission ON iam.role_permissions(permission_id);
CREATE INDEX sessions_user ON auth.sessions(user_id,expires_at);
CREATE INDEX sessions_family ON auth.sessions(token_family_id);
CREATE INDEX audit_date ON audit.events(created_at DESC);
CREATE INDEX auth_events_user_date ON audit.authentication_events(user_id,created_at DESC);

CREATE FUNCTION config.validate_module() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM config.modules WHERE id=NEW.parent_id AND type='GROUP') THEN
      RAISE EXCEPTION 'El padre debe ser GROUP';
    END IF;
    IF EXISTS (WITH RECURSIVE ancestors AS (
      SELECT id,parent_id FROM config.modules WHERE id=NEW.parent_id
      UNION SELECT m.id,m.parent_id FROM config.modules m JOIN ancestors a ON m.id=a.parent_id
    ) SELECT 1 FROM ancestors WHERE id=NEW.id) THEN
      RAISE EXCEPTION 'Ciclo de modulos';
    END IF;
  END IF;
  IF NEW.type <> 'GROUP' AND EXISTS (SELECT 1 FROM config.modules WHERE parent_id=NEW.id) THEN
    RAISE EXCEPTION 'Solo GROUP puede tener hijos';
  END IF;
  RETURN NEW;
END $$;
-- Serializar modificaciones de jerarquia desde el servicio (transaccion SERIALIZABLE).
CREATE TRIGGER validate_module BEFORE INSERT OR UPDATE ON config.modules
FOR EACH ROW EXECUTE FUNCTION config.validate_module();

CREATE FUNCTION config.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON auth.users FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON auth.credentials FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON auth.sessions FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON auth.password_reset_tokens FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON config.modules FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.roles FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.permissions FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.role_permissions FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.user_roles FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON iam.user_permissions FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON config.settings FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();
CREATE TRIGGER touch_updated_at BEFORE UPDATE ON config.user_preferences FOR EACH ROW EXECUTE FUNCTION config.touch_updated_at();

-- El backend valida la sesion y obtiene el user_id autenticado.
-- Los modulos y todos sus ancestros deben estar activos.
CREATE FUNCTION iam.has_permission(p_user_id uuid,p_code text)
RETURNS boolean LANGUAGE sql STABLE AS $$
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
$$;

-- Catalogo inicial exclusivamente administrativo.
INSERT INTO config.modules(code,name,type,route,icon,sort_order,is_system) VALUES
 ('dashboard','Inicio','PAGE','/dashboard','Dashboard',10,true),
 ('admin','Administración','GROUP',NULL,'Settings',20,true);
INSERT INTO config.modules(parent_id,code,name,type,route,icon,sort_order,is_system)
SELECT m.id,v.code,v.name,'PAGE',v.route,v.icon,v.ord,true FROM config.modules m CROSS JOIN (VALUES
 ('admin.users','Usuarios','/admin/users','People',10),
 ('admin.roles','Roles','/admin/roles','Security',20),
 ('admin.permissions','Permisos','/admin/permissions','Key',30),
 ('admin.modules','Módulos','/admin/modules','Apps',40),
 ('admin.settings','Configuración','/admin/settings','Tune',50),
 ('admin.audit','Auditoría','/admin/audit','History',60)
) v(code,name,route,icon,ord) WHERE m.code='admin';
INSERT INTO iam.permissions(module_id,code,name,action,is_system)
SELECT id,code||'.access','Acceder','access',true FROM config.modules WHERE type='PAGE';
INSERT INTO iam.permissions(module_id,code,name,action,is_system)
SELECT m.id,m.code||'.'||v.action,v.name,v.action,true FROM config.modules m JOIN (VALUES
 ('admin.users','read','Consultar'),('admin.users','create','Crear'),('admin.users','update','Editar'),('admin.users','suspend','Suspender'),('admin.users','revoke_sessions','Revocar sesiones'),
 ('admin.roles','read','Consultar'),('admin.roles','manage','Administrar'),('admin.roles','assign','Asignar'),
 ('admin.permissions','read','Consultar'),('admin.permissions','manage','Administrar'),('admin.permissions','assign','Asignar excepciones'),
 ('admin.modules','read','Consultar'),('admin.modules','manage','Administrar'),
 ('admin.settings','read','Consultar'),('admin.settings','manage','Administrar'),('admin.audit','read','Consultar')
) v(module,action,name) ON m.code=v.module;
-- El backend debe validar sesiones, aplicar Argon2id, rotar refresh tokens,
-- registrar auditoria sin secretos, impedir escalamiento de privilegios,
-- validar rutas y JSON Schema, y usar un rol SQL de minimo privilegio.
-- No se crean usuarios ni roles administrativos predeterminados.
-- Si se usa cache, invalidar cambios de usuarios, roles, permisos y modulos,
-- y respetar vencimientos de asignaciones. No exponer has_permission al cliente.
-- Para settings usar COALESCE(value, default_value).
