-- The security groups screen exists now (Phase 3): show the module in the menu. Who sees it still
-- depends on admin.security_groups.access (the administrator role and, while their group is
-- active, its delegated administrators).
UPDATE config.modules
   SET is_visible = true,
       updated_at = now()
 WHERE code = 'admin.security_groups'
   AND is_visible = false;
