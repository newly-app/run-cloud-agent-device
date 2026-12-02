import { createHash } from 'node:crypto';
import type { SimulatorSession } from '@run-cloud/sdk';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { ProviderProfileFieldDeclaration } from '@agent-device/contracts/provider-profile-fields';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';

export const RUNCLOUD_PROVIDER = 'runcloud';
export const RUNCLOUD_SERVICE = 'run.cloud';

/** The two device kinds run.cloud rents, spelled the way its SDK names its clients. */
export type RunCloudPlatform = 'ios' | 'android';

/** The tag every session a lease starts carries, so a daemon that lost the lease can find it again. */
export const RUNCLOUD_LEASE_TAG = 'agent-device-lease';

/**
 * run.cloud picks the device with `--device` and, on iOS, the runtime with `--provider-os-version`.
 * Every other cloud profile field is refused rather than silently dropped.
 */
export const RUNCLOUD_PROFILE_FIELDS: ProviderProfileFieldDeclaration = {
  provider: RUNCLOUD_PROVIDER,
  label: RUNCLOUD_SERVICE,
  fields: {
    providerApp: 'refused',
    providerOsVersion: 'consumed',
    providerDeviceType: 'refused',
    providerProject: 'refused',
    providerBuild: 'refused',
    providerSessionName: 'refused',
    providerDeviceOrientation: 'refused',
    providerGeoLocation: 'refused',
    providerTimezone: 'refused',
    providerAppiumVersion: 'refused',
    providerLanguage: 'refused',
    providerLocale: 'refused',
    providerNetworkProfile: 'refused',
    providerCustomNetwork: 'refused',
    providerNoResignApp: 'refused',
    providerNetworkLogs: 'refused',
    providerNetworkHosts: 'refused',
    awsProjectArn: 'refused',
    awsDeviceArn: 'refused',
    awsAppArn: 'refused',
    awsRegion: 'refused',
    awsInteractionMode: 'refused',
  },
};

/** The iOS Simulators run.cloud offers: its `model` family and the Simulator device type behind it. */
const IOS_DEVICES = {
  iphone: { model: 'iphone', deviceName: 'iPhone 17e' },
  ipad: { model: 'ipad', deviceName: 'iPad (A16)' },
} as const;
type IosDeviceKey = keyof typeof IOS_DEVICES;

/** The iOS runtimes run.cloud offers. */
const IOS_PLATFORM_VERSIONS = ['26.5'] as const;

/** run.cloud's default Android emulator family. */
export const ANDROID_DEFAULT_MODEL = 'pixel';

export type RunCloudDeviceSelection =
  | Readonly<{
      platform: 'ios';
      /** The name the device carries, and so the name `--device` selects it by later. */
      name: string;
      model: string;
      deviceName: string;
      platformVersion?: string;
    }>
  | Readonly<{ platform: 'android'; name: string; model: string }>;

/**
 * The device a lease asks for. iOS: `--device iphone` (default) or `ipad`, or the Simulator's own
 * name (`iPhone 17e`, `iPad (A16)`); `--provider-os-version` takes 26 or 26.5. Android: `--device`
 * is the emulator family (`pixel` by default), and run.cloud picks the Android version.
 */
export function selectRunCloudDevice(
  platform: RunCloudPlatform,
  flags: Readonly<Record<string, unknown>> | undefined,
): RunCloudDeviceSelection {
  const requested = readString(flags?.device);
  const version = readString(flags?.providerOsVersion);
  if (platform === 'android') {
    if (version !== undefined) {
      throw new AppError(
        'INVALID_ARGS',
        `run.cloud picks the Android version itself; leave --provider-os-version out (got ${version}).`,
      );
    }
    const model = requested ?? ANDROID_DEFAULT_MODEL;
    if (model.length > 100) {
      throw new AppError(
        'INVALID_ARGS',
        'run.cloud Android --device must be at most 100 characters.',
      );
    }
    return { platform, name: model, model };
  }
  const name = (requested ?? 'iphone').toLowerCase();
  const key = (Object.keys(IOS_DEVICES) as IosDeviceKey[]).find(
    (candidate) => candidate === name || IOS_DEVICES[candidate].deviceName.toLowerCase() === name,
  );
  if (!key) {
    throw new AppError(
      'INVALID_ARGS',
      `run.cloud has no iOS device "${requested}"; use --device iphone (iPhone 17e) or ipad (iPad (A16)).`,
    );
  }
  const device = IOS_DEVICES[key];
  let platformVersion: string | undefined;
  if (version !== undefined) {
    platformVersion = IOS_PLATFORM_VERSIONS.find(
      (candidate) => candidate === version || candidate.split('.')[0] === version,
    );
    if (!platformVersion) {
      throw new AppError(
        'INVALID_ARGS',
        `run.cloud has no iOS ${version}; its Simulators run iOS ${IOS_PLATFORM_VERSIONS.join(', ')}, so leave --provider-os-version out or pass one of those.`,
      );
    }
  }
  return {
    platform,
    name: device.deviceName,
    model: device.model,
    deviceName: device.deviceName,
    ...(platformVersion ? { platformVersion } : {}),
  };
}

export function sessionDeviceSelection(session: SimulatorSession): RunCloudDeviceSelection {
  if (session.platform === 'android') {
    const model = session.model ?? ANDROID_DEFAULT_MODEL;
    return { platform: 'android', name: model, model };
  }
  const model = session.model ?? 'iphone';
  const name = session.deviceName ?? IOS_DEVICES[model === 'ipad' ? 'ipad' : 'iphone'].deviceName;
  return { platform: 'ios', name, model, deviceName: name };
}

export function platformForLeaseBackend(backend: string): RunCloudPlatform | undefined {
  if (backend === 'ios-instance') return 'ios';
  if (backend === 'android-instance') return 'android';
  return undefined;
}

export function buildRunCloudDevice(
  lease: DeviceLease,
  selection: RunCloudDeviceSelection,
  osVersion?: string | null,
): DeviceInfo {
  const shared = {
    id: runCloudDeviceId(selection.platform, lease.leaseId),
    // `--device` selects a device by its name, and connect saves this name as the profile's device.
    name: selection.name,
    target: 'mobile' as const,
    booted: true,
    ...(osVersion ? { osVersion } : {}),
  };
  return selection.platform === 'ios'
    ? {
        ...shared,
        platform: 'apple',
        appleOs: 'ios',
        kind: 'simulator',
        model: selection.deviceName,
      }
    : { ...shared, platform: 'android', kind: 'emulator', model: selection.model };
}

export function parseRunCloudDeviceId(
  value: string,
): { platform: RunCloudPlatform; leaseId: string } | undefined {
  // Exactly the three segments `runCloudDeviceId` writes; a lease id with a separator is not ours.
  const parts = value.split(':');
  if (parts.length !== 3) return undefined;
  const [prefix, platform, leaseId] = parts;
  if (prefix !== RUNCLOUD_PROVIDER || (platform !== 'ios' && platform !== 'android') || !leaseId) {
    return undefined;
  }
  return { platform, leaseId };
}

/** The exact device identities a run.cloud runtime owns: ids it built, in the shape their platform implies. */
export function isSupportedRunCloudDevice(device: DeviceInfo): boolean {
  const parsed = parseRunCloudDeviceId(device.id);
  if (!parsed || device.target !== 'mobile' || device.iosPhysicalDeviceBackend !== undefined) {
    return false;
  }
  return parsed.platform === 'ios'
    ? device.platform === 'apple' && device.appleOs === 'ios' && device.kind === 'simulator'
    : device.platform === 'android' && device.appleOs === undefined && device.kind === 'emulator';
}

function runCloudDeviceId(platform: RunCloudPlatform, leaseId: string): string {
  return `${RUNCLOUD_PROVIDER}:${platform}:${leaseId}`;
}

/** run.cloud idempotency keys take 1-200 printable characters; a lease id that does not fit is hashed. */
export function leaseIdempotencyKey(leaseId: string): string {
  const key = `agent-device-lease-${leaseId}`;
  return /^[!-~]{1,200}$/.test(key) ? key : `agent-device-lease-${hash(leaseId)}`;
}

/** run.cloud tag values take up to 256 characters; a lease id that does not fit is hashed. */
export function leaseTagValue(leaseId: string): string {
  return /^[ -~]{1,256}$/.test(leaseId) ? leaseId : `sha256-${hash(leaseId)}`;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
