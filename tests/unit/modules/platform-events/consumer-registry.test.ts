import { describe, expect, it } from 'vitest';
import {
  createConsumerSet,
  createSubscriptionRegistry,
  InvalidSubscriptionError,
} from '../../../../src/modules/platform-events/application/consumer-registry.ts';
import type { EventConsumer } from '../../../../src/modules/platform-events/application/ports/event-ports.ts';

const consumer = (code: string, subscribesTo: readonly string[]): EventConsumer => ({
  code,
  subscribesTo,
  handle: () => Promise.resolve(),
});

describe('createSubscriptionRegistry', () => {
  it('lists the consumers of each event type in declaration order', () => {
    const registry = createSubscriptionRegistry([
      { code: 'notifications.in_app', subscribesTo: ['iam.user_roles.changed', 'a.b'] },
      { code: 'audit.projection', subscribesTo: ['iam.user_roles.changed'] },
    ]);
    expect(registry.consumerCodesFor('iam.user_roles.changed')).toEqual([
      'notifications.in_app',
      'audit.projection',
    ]);
    expect(registry.consumerCodesFor('a.b')).toEqual(['notifications.in_app']);
    expect(registry.consumerCodesFor('nobody.listens')).toEqual([]);
  });

  it('counts a type repeated in one subscription once', () => {
    const registry = createSubscriptionRegistry([{ code: 'x', subscribesTo: ['a.b', 'a.b'] }]);
    expect(registry.consumerCodesFor('a.b')).toEqual(['x']);
  });

  it.each([
    ['an invalid code', [{ code: 'Bad Code', subscribesTo: ['a.b'] }]],
    [
      'a duplicated code',
      [
        { code: 'x', subscribesTo: ['a.b'] },
        { code: 'x', subscribesTo: ['c.d'] },
      ],
    ],
    ['an empty subscription', [{ code: 'x', subscribesTo: [] }]],
    ['an invalid event type', [{ code: 'x', subscribesTo: ['nope'] }]],
  ])('rejects %s at startup', (_case, subscriptions) => {
    expect(() => createSubscriptionRegistry(subscriptions)).toThrow(InvalidSubscriptionError);
  });
});

describe('createConsumerSet', () => {
  const registry = createSubscriptionRegistry([
    { code: 'notifications.in_app', subscribesTo: ['a.b', 'c.d'] },
  ]);

  it('accepts consumers that match their subscriptions one to one', () => {
    const consumers = [consumer('notifications.in_app', ['c.d', 'a.b'])];
    expect(createConsumerSet(registry, consumers).map((c) => c.code)).toEqual([
      'notifications.in_app',
    ]);
  });

  it('rejects a consumer without subscription', () => {
    expect(() =>
      createConsumerSet(registry, [
        consumer('notifications.in_app', ['a.b', 'c.d']),
        consumer('other', ['a.b']),
      ]),
    ).toThrow('Consumer "other" has no subscription.');
  });

  it('rejects a duplicated consumer', () => {
    const one = consumer('notifications.in_app', ['a.b', 'c.d']);
    expect(() => createConsumerSet(registry, [one, one])).toThrow('Duplicated consumer');
  });

  it('rejects a consumer that observes other events than declared', () => {
    expect(() => createConsumerSet(registry, [consumer('notifications.in_app', ['a.b'])])).toThrow(
      'observes other events',
    );
  });

  it('rejects a subscription without a consumer (its events would wait forever)', () => {
    expect(() => createConsumerSet(registry, [])).toThrow(
      'Subscriptions without a consumer: notifications.in_app.',
    );
  });
});
