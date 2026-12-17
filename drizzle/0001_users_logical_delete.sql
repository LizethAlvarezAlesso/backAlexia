-- Logical deletion of users: status DELETED keeps the row (audit, foreign keys) but the person
-- can no longer sign in and no longer appears in the user list.
ALTER TABLE auth.users DROP CONSTRAINT users_status_check;--> statement-breakpoint
ALTER TABLE auth.users ADD CONSTRAINT users_status_check
  CHECK (status IN ('PENDING','ACTIVE','SUSPENDED','INACTIVE','DELETED'));--> statement-breakpoint

-- Permission to delete users (module + action), held by administrators like every permission.
INSERT INTO iam.permissions (module_id, code, name, action, is_system)
SELECT m.id, 'admin.users.delete', 'Eliminar', 'delete', true
FROM config.modules m WHERE m.code = 'admin.users'
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint
INSERT INTO iam.role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM iam.roles r CROSS JOIN iam.permissions p
WHERE r.code = 'administrator' AND p.code = 'admin.users.delete'
ON CONFLICT DO NOTHING;
