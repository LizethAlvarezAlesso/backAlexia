import { Type } from 'typebox';

/** Largest value of a PostgreSQL `integer` column (INTEGER IDENTITY primary keys). */
export const ENTITY_ID_MAX = 2_147_483_647;

/**
 * Identifier of a stored record: a positive INTEGER IDENTITY. In paths it arrives as text and
 * is coerced; anything that is not a whole number in range is rejected with 400.
 */
export const EntityId = Type.Integer({ minimum: 1, maximum: ENTITY_ID_MAX });
export const NullableEntityId = Type.Union([EntityId, Type.Null()]);
