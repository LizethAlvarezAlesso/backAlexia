-- Alexia AI (cross-cutting assistant, frontend shell only for now). It is not a page: a GROUP
-- module with no pages never appears in the menu, it only owns the permissions. They are not
-- administrative (no admin.* prefix), so security groups may authorize them in their catalog.
--   ai_assistant.access: see the assistant in the Navbar (read-only without chat).
--   ai_assistant.chat:   send queries. The future AI service must check it on every request.
INSERT INTO config.modules (code, name, description, type, route, icon, sort_order, is_visible, is_system)
VALUES ('ai_assistant', 'Alexia AI', 'Asistente inteligente transversal.', 'GROUP', NULL, 'AutoAwesome', 90, false, true)
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint

INSERT INTO iam.permissions (module_id, code, name, action, is_system)
SELECT m.id, m.code || '.' || v.action, v.name, v.action, true
FROM config.modules m CROSS JOIN (VALUES
  ('access', 'Acceder'), ('chat', 'Realizar consultas')
) v(action, name)
WHERE m.code = 'ai_assistant'
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint

-- IT administrators get both; any other role receives them from Permisos por rol.
INSERT INTO iam.role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM iam.roles r CROSS JOIN iam.permissions p
WHERE r.code = 'administrator' AND r.is_system AND r.group_id IS NULL
  AND p.code IN ('ai_assistant.access', 'ai_assistant.chat')
ON CONFLICT DO NOTHING;--> statement-breakpoint

-- Their effective permissions changed: invalidate any cached copy.
UPDATE auth.users u
   SET permissions_version = permissions_version + 1
 WHERE EXISTS (SELECT 1 FROM iam.user_roles ur JOIN iam.roles r ON r.id = ur.role_id
               WHERE ur.user_id = u.id AND r.code = 'administrator' AND r.is_system AND r.group_id IS NULL);
