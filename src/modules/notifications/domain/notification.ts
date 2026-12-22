/**
 * Notifications domain (docs/architecture/notifications-proposal.md, phase 1: IN_APP only).
 * Pure TypeScript: no framework, no persistence.
 */

export const NOTIFICATION_SEVERITIES = ['INFO', 'SUCCESS', 'WARNING', 'ERROR'] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export const NOTIFICATION_CATEGORIES = ['SECURITY', 'ADMINISTRATION', 'SYSTEM'] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * Who receives a notification. Fixed targets reference IAM rows; `EVENT_SUBJECT` is the person
 * the event is about (`payload.subjectUserId`) and `EVENT_ACTOR` the person who caused it.
 */
export const RECIPIENT_KINDS = [
  'USER',
  'ROLE',
  'PERMISSION',
  'SECURITY_GROUP',
  'EVENT_SUBJECT',
  'EVENT_ACTOR',
] as const;
export type RecipientKind = (typeof RECIPIENT_KINDS)[number];

export const NOTIFICATION_TITLE_MAX_LENGTH = 200;
export const NOTIFICATION_BODY_MAX_LENGTH = 1000;
export const INBOX_MAX_PAGE_SIZE = 50;

/** A configured kind of notification, triggered by one platform event type. */
export interface NotificationType {
  readonly id: number;
  readonly code: string;
  readonly eventType: string;
  readonly severity: NotificationSeverity;
  readonly titleTemplate: string;
  readonly bodyTemplate: string;
  /** Key the frontend maps to a screen; never a URL. */
  readonly actionKey: string | null;
}

/** One target of a rule. `targetId` is the user, role, permission or group id (null for EVENT_*). */
export interface RecipientTarget {
  readonly kind: RecipientKind;
  readonly targetId: number | null;
}

/** A notification type with the recipients of its active rules. */
export interface NotificationTypeWithTargets extends NotificationType {
  readonly targets: readonly RecipientTarget[];
}

/** A rendered notification about to be stored. */
export interface NewNotification {
  readonly typeId: number;
  readonly sourceEventId: number;
  readonly deduplicationKey: string;
  readonly title: string;
  readonly body: string;
  readonly severity: NotificationSeverity;
  readonly entityType: string | null;
  readonly entityId: number | null;
  readonly actionKey: string | null;
}

/** An entry of a person's inbox. */
export interface InboxItem {
  readonly id: number;
  readonly type: string;
  readonly severity: NotificationSeverity;
  readonly title: string;
  readonly body: string;
  readonly actionKey: string | null;
  readonly entityType: string | null;
  readonly entityId: number | null;
  readonly publishedAt: Date;
  readonly readAt: Date | null;
}

export class TemplateValueMissingError extends Error {
  override readonly name = 'TemplateValueMissingError';
  readonly placeholder: string;

  constructor(placeholder: string) {
    super(`Template value missing: ${placeholder}`);
    this.placeholder = placeholder;
  }
}

const PLACEHOLDER = /\{\{\s*([a-zA-Z][a-zA-Z0-9]*)\s*\}\}/g;
/** Shown for an empty list, so a sentence never ends in nothing. */
const EMPTY_LIST = 'ninguno';

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.length === 0 ? EMPTY_LIST : value.join(', ');
  }
  return undefined;
}

const graphemes = new Intl.Segmenter('es', { granularity: 'grapheme' });

/** Cuts at a character boundary (accents and emoji stay whole) and marks the cut with an ellipsis. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let result = '';
  for (const { segment } of graphemes.segment(text)) {
    if (result.length + segment.length > max - 1) break;
    result += segment;
  }
  return `${result}…`;
}

/**
 * Fills `{{name}}` placeholders with payload values: strings, finite numbers or lists of strings.
 * The result is plain text (the frontend never renders it as HTML). A placeholder without a usable
 * value is a configuration error and is reported, never rendered half-empty.
 */
export function renderTemplate(
  template: string,
  values: Readonly<Record<string, unknown>>,
  maxLength: number,
): string {
  const rendered = template.replace(PLACEHOLDER, (_match, name: string) => {
    const text = Object.hasOwn(values, name) ? textOf(values[name]) : undefined;
    if (text === undefined) throw new TemplateValueMissingError(name);
    return text;
  });
  return truncate(rendered.replace(/\s+/g, ' ').trim(), maxLength);
}

/** Stable per event and type: reprocessing the same event never duplicates the notification. */
export function deduplicationKey(eventId: number, typeCode: string): string {
  return `${String(eventId)}:${typeCode}`;
}
