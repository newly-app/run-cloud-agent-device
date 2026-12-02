import type { CliFlags } from '@agent-device/contracts/command';
import { rejectRefusedProviderProfileFields } from '@agent-device/contracts/provider-profile-fields';
import type { ProviderConnectionVerification } from '@agent-device/contracts/remote';
import { AppError } from '@agent-device/kernel/errors';
import {
  createRunCloudApi,
  readAttachedSession,
  runCloudCall,
  type RunCloudSessionAttachment,
} from './client.ts';
import {
  RUNCLOUD_PROFILE_FIELDS,
  RUNCLOUD_PROVIDER,
  RUNCLOUD_SERVICE,
  selectRunCloudDevice,
  sessionDeviceSelection,
  type RunCloudPlatform,
} from './device.ts';

/** The variables `@run-cloud/sdk` reads its key from, in the order it reads them. */
export const RUNCLOUD_CREDENTIAL_VARIABLES = [
  'RUN_CLOUD_API_KEY',
  'RUN_CLOUD_API_TOKEN',
  'RUN_CLOUD_CI_ENVIRONMENT_TOKEN',
] as const;
export const RUNCLOUD_BASE_URL_VARIABLE = 'RUN_CLOUD_API_URL';

type Env = Readonly<Record<string, string | undefined>>;

/** Read the same bearer whether the router passes the booking URL or extracts its token. */
export function readRunCloudAttachment(env: Env): RunCloudSessionAttachment | undefined {
  const value = env.RUN_CLOUD_API_TOKEN?.trim() || readRunCloudApiKey(env);
  if (!value) return undefined;
  const url = URL.parse(value);
  const token = url ? url.searchParams.get('token') : value;
  const invalid = () =>
    new AppError('INVALID_ARGS', 'Expected a signed run.cloud booking URL or its session token.');
  if (url && (url.protocol !== 'https:' || !token?.startsWith('eyJ'))) throw invalid();
  if (!token?.startsWith('eyJ')) return undefined;
  // Decode only to select the device. The run.cloud API authenticates the bearer.
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());
  } catch {
    throw invalid();
  }
  if (claims?.aud !== 'serve-sim' || claims.scope !== 'serve-sim.embed') {
    if (url) throw invalid();
    return undefined;
  }
  const project = claims.project_id;
  const match =
    typeof project === 'string' && /^run-cloud:(ios|android):([A-Za-z0-9_-]{1,128})$/.exec(project);
  if (
    !match ||
    (url?.searchParams.has('project_id') && url.searchParams.get('project_id') !== project)
  )
    throw invalid();
  return { platform: match[1] as RunCloudPlatform, sessionId: match[2]!, token };
}

export function requireAttachedPlatform(
  attachment: RunCloudSessionAttachment,
  flags: Pick<CliFlags, 'platform' | 'device' | 'providerOsVersion'>,
): RunCloudPlatform {
  if (flags.platform !== undefined && requireRunCloudPlatform(flags) !== attachment.platform) {
    throw new AppError(
      'INVALID_ARGS',
      `The run.cloud credential is for an ${attachment.platform} session.`,
    );
  }
  if (flags.device || flags.providerOsVersion) {
    throw new AppError(
      'INVALID_ARGS',
      'The booked run.cloud session already has a device and OS version.',
    );
  }
  return attachment.platform;
}

export function readRunCloudApiKey(env: Env): string | undefined {
  for (const name of RUNCLOUD_CREDENTIAL_VARIABLES) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function readRunCloudBaseUrl(env: Env): string | undefined {
  return env[RUNCLOUD_BASE_URL_VARIABLE]?.trim() || undefined;
}

export function requireRunCloudApiKey(env: Env, command: string): string {
  const key = readRunCloudApiKey(env);
  if (!key) {
    throw new AppError('INVALID_ARGS', `${command} needs RUN_CLOUD_API_KEY, a run.cloud API key.`, {
      hint: 'Create an API key at https://run.cloud/dashboard/keys.',
    });
  }
  return key;
}

/** `--platform ios` (the default) or `--platform android`. */
export function requireRunCloudPlatform(flags: Pick<CliFlags, 'platform'>): RunCloudPlatform {
  const platform = flags.platform;
  if (platform === undefined || platform === 'ios' || platform === 'apple') return 'ios';
  if (platform === 'android') return 'android';
  throw new AppError(
    'INVALID_ARGS',
    `run.cloud serves iOS Simulators and Android emulators; pass --platform ios or --platform android (got ${platform}).`,
  );
}

/** `agent-device connect runcloud`: the profile a lease reads. No session starts until a device command. */
export function resolveRunCloudConnection({ flags, env }: { flags: CliFlags; env: Env }) {
  rejectRefusedProviderProfileFields(flags, RUNCLOUD_PROFILE_FIELDS);
  const attachment = readRunCloudAttachment(env);
  if (!attachment) requireRunCloudApiKey(env, `connect ${RUNCLOUD_PROVIDER}`);
  const platform = attachment
    ? requireAttachedPlatform(attachment, flags)
    : requireRunCloudPlatform(flags);
  const selection = selectRunCloudDevice(platform, flags);
  return {
    profile: {
      leaseProvider: RUNCLOUD_PROVIDER,
      platform,
      // The device's own name, so later commands select it by the name the device carries.
      ...(flags.device ? { device: selection.name } : {}),
      ...(flags.providerOsVersion ? { providerOsVersion: flags.providerOsVersion } : {}),
    } as const,
  };
}

/** Checks the key with one authenticated read of the platform's sessions; it starts nothing. */
export async function verifyRunCloudConnection({
  flags,
  env,
  fetch,
}: {
  flags: CliFlags;
  env: Env;
  fetch?: typeof globalThis.fetch;
}): Promise<ProviderConnectionVerification> {
  rejectRefusedProviderProfileFields(flags, RUNCLOUD_PROFILE_FIELDS);
  const attachment = readRunCloudAttachment(env);
  const api = createRunCloudApi({
    apiKey: attachment?.token ?? requireRunCloudApiKey(env, `connect ${RUNCLOUD_PROVIDER}`),
    baseUrl: readRunCloudBaseUrl(env),
    fetch,
  });
  const platform = attachment
    ? requireAttachedPlatform(attachment, flags)
    : requireRunCloudPlatform(flags);
  const booked = attachment ? await readAttachedSession(api, attachment) : undefined;
  const selection = booked ? sessionDeviceSelection(booked) : selectRunCloudDevice(platform, flags);
  if (!booked) await runCloudCall('verify', async () => await api[platform].list());
  const osVersion =
    booked?.platformVersion ??
    booked?.osVersion ??
    (selection.platform === 'ios' ? selection.platformVersion : undefined);
  return {
    provider: RUNCLOUD_PROVIDER,
    service: RUNCLOUD_SERVICE,
    verificationMessage: attachment
      ? 'Connected to the booked run.cloud session.'
      : `run.cloud API key verified; the ${platform === 'ios' ? 'Simulator' : 'emulator'} starts on the first device command.`,
    device: {
      status: 'deferred',
      name: selection.name,
      platform,
      ...(osVersion ? { osVersion } : {}),
    },
    app: {
      status: 'missing',
      message: attachment
        ? 'Open an installed app or use agent-device install.'
        : platform === 'ios'
          ? 'Install a Simulator .app after the session starts: agent-device install <bundle id> <path>.'
          : 'Install an .apk after the session starts: agent-device install <package> <path>.',
    },
  };
}
