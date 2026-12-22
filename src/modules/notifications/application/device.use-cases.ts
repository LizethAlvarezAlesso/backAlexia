import { deviceLabel, type PushPlatform } from '../domain/push.ts';
import type { DeviceRepository } from './ports/push-ports.ts';

/** The person and session always come from the authenticated request, never from its body. */
export interface DeviceOwner {
  readonly userId: number;
  readonly sessionId: number;
}

export type RegisterDevice = (
  owner: DeviceOwner,
  device: {
    readonly token: string;
    readonly platform: PushPlatform;
    readonly userAgent: string | undefined;
  },
) => Promise<void>;
export type UnregisterDevice = (owner: DeviceOwner, token: string) => Promise<void>;

export function createRegisterDevice(deps: { readonly devices: DeviceRepository }): RegisterDevice {
  return (owner, { token, platform, userAgent }) =>
    deps.devices.register({ ...owner, token, platform, label: deviceLabel(userAgent) });
}

/** Answers the same whether or not the token was this person's: no existence leak. */
export function createUnregisterDevice(deps: {
  readonly devices: DeviceRepository;
}): UnregisterDevice {
  return (owner, token) => deps.devices.unregister(owner.userId, token);
}
