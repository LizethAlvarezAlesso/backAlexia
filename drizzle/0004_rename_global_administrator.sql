-- The global administration role is shown as "Administrador TI" (ADR-015: the only global
-- administrator; a group never grants administration). Only the default name is replaced, so a
-- name an administrator already chose is kept. The code `administrator` does not change.
UPDATE iam.roles
   SET name = 'Administrador TI',
       updated_at = now()
 WHERE code = 'administrator'
   AND group_id IS NULL
   AND name = 'Administrador';
