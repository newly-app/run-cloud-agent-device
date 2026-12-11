import { execFile } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { SimulatorSession } from '@run-cloud/sdk';
import type {
  DeviceInventoryProvider,
  DeviceLease,
  LeaseLifecycleContext,
  LeaseLifecycleProvider,
  ProviderDeviceInstallOptions,
  ProviderDeviceInstallResult,
  ProviderDeviceRuntime,
  ProviderExpiredLeaseRecovery,
  ProviderLeaseRelease,
  ProviderRentalIdentity,
} from '@agent-device/contracts/device';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import { LEASE_REASONS } from '@agent-device/contracts/lease-scope';
import { providerRuntimeOwner } from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeProviderModule,
} from '@agent-device/contracts/platform-runtime-operations';
import { rejectRefusedProviderProfileFields } from '@agent-device/contracts/provider-profile-fields';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import {
  createRunCloudApi,
  readAttachedSession,
  runCloudCall,
  RUNCLOUD_DEFAULT_API_URL,
  type RunCloudApi,
  type RunCloudSessionAttachment,
} from './client.ts';
import {
  buildRunCloudDevice,
  leaseIdempotencyKey,
  leaseTagValue,
  parseRunCloudDeviceId,
  platformForLeaseBackend,
  RUNCLOUD_LEASE_TAG,
  RUNCLOUD_PROFILE_FIELDS,
  RUNCLOUD_PROVIDER,
  selectRunCloudDevice,
  sessionDeviceSelection,
  type RunCloudDeviceSelection,
  type RunCloudPlatform,
} from './device.ts';
import { createRunCloudInteractor, type RunCloudSession } from './interactor.ts';
import { requireAttachedPlatform } from './connection.ts';
import { renewingRejectedToken } from './hosted-attachment.ts';

export type RunCloudRuntimeOptions = Readonly<{
  /** The run.cloud API key; a lease refuses without one, and the daemon still starts. */
  apiKey?: string;
  /** An externally booked session; its owner retains the rental. */
  attachment?: RunCloudSessionAttachment;
  /** The attachment is a booking service's: a token run.cloud rejects is renewed by connecting again. */
  hosted?: boolean;
  /** https://api.run.cloud unless set. */
  baseUrl?: string;
  clientVersion: string;
  /** Idle time before run.cloud closes a session (`10m` unless set; `none` turns it off). */
  inactivityTimeout?: string;
  /** The longest a session runs; run.cloud's default unless set. */
  hardTimeout?: string;
  runtimeInstance?: string;
  /** Stands in for `@run-cloud/sdk` (tests). */
  api?: RunCloudApi;
  /** How often a session that is not active yet is read again (1 s). */
  readyPollMs?: number;
  /** How long a lost create waits before its session is looked up by tag a second time (2 s). */
  tagRetryMs?: number;
  /**
   * How long after a rental starts a create that never answered may still add its session (2 min).
   * Until then, recovery by tag does not take an empty answer as proof that no session exists.
   */
  createSettleMs?: number;
  /** The host's environment, for the tar that packs an iOS app (its PATH and locale). */
  env?: Readonly<Record<string, string | undefined>>;
}>;

export type RunCloudRuntime = ProviderDeviceRuntime & {
  recoverExpiredLease: ProviderExpiredLeaseRecovery;
  hasLiveSession(device: DeviceInfo): boolean;
  installInstallablePath(
    device: DeviceInfo,
    installablePath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined>;
};

export type RunCloudRuntimeRegistration = Readonly<{
  runtime: RunCloudRuntime;
  platformModule: PlatformRuntimeProviderModule;
}>;

export const DEFAULT_INACTIVITY_TIMEOUT = '10m';
// A session from the pool is active in seconds; one that waits in line, a few minutes.
const READY_WAIT_MS = 6 * 60_000;
const READY_POLL_MS = 1_000;
const TAG_RETRY_MS = 2_000;
// run.cloud stores a session and its tags a few database queries after the create arrives.
const CREATE_SETTLE_MS = 2 * 60_000;
const ENDED_STATES = new Set(['released', 'failed', 'expired', 'ended', 'deleted']);

export function createRunCloudRuntime(
  options: RunCloudRuntimeOptions,
): RunCloudRuntimeRegistration {
  const runtime = new RunCloudRuntimeImplementation(options);
  const owner = providerRuntimeOwner(RUNCLOUD_PROVIDER, runtime.rentalRecoveryPrincipal);
  if (owner.kind !== 'provider-runtime') throw new TypeError('Invalid run.cloud runtime owner');
  return Object.freeze({
    runtime,
    platformModule: Object.freeze({
      owner,
      loadRuntime: async (host: PlatformRuntimeHost) => {
        const { createRunCloudPlatformRuntimeOwner } = await import('./platform-runtime.ts');
        return createRunCloudPlatformRuntimeOwner({
          host,
          runtimeInstance: owner.instance,
          ownsDevice: (device) => runtime.ownsDevice(device),
          hasLiveSession: (device) => runtime.hasLiveSession(device),
          getInteractor: (device, runner) => runtime.getInteractor(device, runner),
          installApp: async (device, appPath, appHint) =>
            await runtime.installInstallablePath(device, appPath, { appIdentifierHint: appHint }),
        });
      },
    }),
  });
}

class RunCloudRuntimeImplementation implements RunCloudRuntime {
  readonly provider = RUNCLOUD_PROVIDER;
  /** The account and API address, never the key itself: a daemon restarted with them may release this runtime's rentals. */
  readonly rentalRecoveryPrincipal: string;
  private readonly options: RunCloudRuntimeOptions;
  private readonly api: RunCloudApi | undefined;
  private readonly sessions = new Map<string, RunCloudSession>();
  private readonly readyPollMs: number;
  private readonly tagRetryMs: number;
  private readonly createSettleMs: number;

  readonly leaseLifecycle: LeaseLifecycleProvider = {
    allocate: async (lease, context) => await this.allocate(lease, context),
    heartbeat: async (lease) => await this.heartbeat(lease),
    recoverRental: async (lease, identity, recordInstance) =>
      await this.recoverRental(lease, identity, recordInstance),
    release: async (lease): Promise<ProviderLeaseRelease | undefined> => {
      if (lease.leaseProvider !== this.provider) return undefined;
      try {
        const provider = await this.release(lease);
        return { release: 'confirmed', ...(provider ? { provider } : {}) };
      } catch (error) {
        return { release: 'unknown', error };
      }
    },
  };

  readonly recoverExpiredLease: ProviderExpiredLeaseRecovery = async (lease) => {
    if (lease.leaseProvider !== this.provider || !platformForLeaseBackend(lease.backend)) {
      throw new AppError('UNSUPPORTED_OPERATION', 'run.cloud cannot recover this expired lease.', {
        leaseId: lease.leaseId,
        leaseProvider: lease.leaseProvider,
        leaseBackend: lease.backend,
      });
    }
    await this.release(lease);
  };

  readonly deviceInventoryProvider: DeviceInventoryProvider = async (request) => {
    if (request.leaseProvider !== this.provider || !request.leaseId) return null;
    const session = this.sessions.get(request.leaseId);
    if (!session) return null;
    const wanted = request.platform as string | undefined;
    const matches =
      !wanted ||
      (session.platform === 'ios' ? wanted === 'ios' || wanted === 'apple' : wanted === 'android');
    return matches ? [session.device] : [];
  };

  constructor(options: RunCloudRuntimeOptions) {
    this.options = options;
    const apiKey = options.attachment?.token ?? options.apiKey;
    this.rentalRecoveryPrincipal = resolveRuntimeInstance({ ...options, apiKey });
    const baseUrl = options.baseUrl;
    const api = options.api ?? (apiKey ? createRunCloudApi({ apiKey, baseUrl }) : undefined);
    this.api = api && options.hosted ? renewingRejectedToken(api) : api;
    this.readyPollMs = options.readyPollMs ?? READY_POLL_MS;
    this.tagRetryMs = options.tagRetryMs ?? TAG_RETRY_MS;
    this.createSettleMs = options.createSettleMs ?? CREATE_SETTLE_MS;
  }

  ownsDevice(device: DeviceInfo): boolean {
    return parseRunCloudDeviceId(device.id) !== undefined;
  }

  hasLiveSession(device: DeviceInfo): boolean {
    return this.sessionFor(device) !== undefined;
  }

  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined {
    const session = this.sessionFor(device);
    if (!session || !this.api) return undefined;
    return createRunCloudInteractor({
      api: this.api,
      session,
      ...(runner?.signal ? { signal: runner.signal } : {}),
    });
  }

  async installApp(
    device: DeviceInfo,
    app: string,
    appPath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    return await this.installInstallablePath(device, appPath, {
      ...options,
      appIdentifierHint: options?.appIdentifierHint ?? app,
    });
  }

  /**
   * An app onto the session: an iOS Simulator `.app` (packed into a `.tar.gz`) or a `.zip` or
   * `.tar.gz` of one, or an Android `.apk`. run.cloud stores it as an asset and installs it.
   */
  async installInstallablePath(
    device: DeviceInfo,
    installablePath: string,
    options?: ProviderDeviceInstallOptions,
  ): Promise<ProviderDeviceInstallResult | undefined> {
    const session = this.sessionFor(device);
    if (!session) return undefined;
    const api = this.requireApi();
    const archive = await packRunCloudApp(
      session.platform,
      installablePath,
      this.options.env ?? {},
    );
    try {
      const bytes = await fs.promises.readFile(archive.file);
      const installed = await runCloudCall(
        'install',
        async () =>
          await api[session.platform].install(session.sessionId, new Blob([bytes]), {
            filename: archive.filename,
          }),
      );
      const metadata = installed.asset?.metadata ?? {};
      const identifier =
        readString(metadata.bundleId) ??
        readString(metadata.packageName) ??
        readString(options?.appIdentifierHint ?? options?.packageNameHint);
      if (!identifier) return {};
      return session.platform === 'android'
        ? { packageName: identifier, launchTarget: identifier }
        : { bundleId: identifier, launchTarget: identifier };
    } finally {
      await archive.cleanup();
    }
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    if (this.options.attachment || sessions.length === 0 || !this.api) return;
    await Promise.allSettled(
      sessions.map(async (session) => await this.stopSession(session.platform, session.sessionId)),
    );
  }

  private async allocate(
    lease: DeviceLease,
    context?: LeaseLifecycleContext,
  ): Promise<Record<string, unknown> | undefined> {
    const platform = this.platformOf(lease);
    if (!platform) return undefined;
    rejectRefusedProviderProfileFields(context?.flags, RUNCLOUD_PROFILE_FIELDS);
    const existing = this.sessions.get(lease.leaseId);
    if (existing) return { runCloudSessionId: existing.sessionId, device: existing.device };
    const attachment = this.options.attachment;
    const requested = attachment ? undefined : selectRunCloudDevice(platform, context?.flags);
    const api = this.requireApi();
    context?.signal?.throwIfAborted();
    if (requested) context?.rental?.beforeCreate(leaseTagValue(lease.leaseId));
    let sessionId: string | undefined;
    try {
      let active: SimulatorSession;
      if (attachment) {
        // A booking service such as Device Router booked the session from these same --device and --os.
        const flags = this.options.hosted ? { platform } : { ...context?.flags, platform };
        requireAttachedPlatform(attachment, flags);
        active = await readAttachedSession(api, attachment);
        if (this.sessions.size > 0 && !this.sessions.has(lease.leaseId)) {
          throw new AppError(
            'INVALID_ARGS',
            'The booked run.cloud session already has a local attachment.',
          );
        }
      } else {
        const created = await runCloudCall(
          'create',
          async () => await api[platform].create(this.createOptions(lease, requested!)),
        );
        sessionId = created.id;
        context?.rental?.rented(created.id);
        active = await this.untilActive(api, platform, created, context);
      }
      context?.signal?.throwIfAborted();
      const session: RunCloudSession = {
        lease,
        platform,
        sessionId: active.id,
        device: buildRunCloudDevice(
          lease,
          requested ?? sessionDeviceSelection(active),
          active.platformVersion ?? active.osVersion ?? undefined,
        ),
      };
      this.sessions.set(lease.leaseId, session);
      return { runCloudSessionId: active.id, device: session.device };
    } catch (error) {
      // The daemon drops a lease that failed to allocate without asking the provider to release it,
      // so whatever this allocation started is released here. A cancelled allocation ends with the
      // cancellation itself, whichever await the abort reached.
      const failure = context?.signal?.aborted ? context.signal.reason : error;
      if (attachment) throw releaseConfirmed(failure);
      throw await this.releaseUnallocated(api, platform, lease, sessionId, failure);
    }
  }

  private createOptions(lease: DeviceLease, selection: RunCloudDeviceSelection) {
    const inactivityTimeout = this.options.inactivityTimeout ?? DEFAULT_INACTIVITY_TIMEOUT;
    return {
      model: selection.model,
      ...(selection.platform === 'ios'
        ? {
            'runcloud:options': {
              deviceName: selection.deviceName,
              ...(selection.platformVersion ? { platformVersion: selection.platformVersion } : {}),
            },
          }
        : {}),
      displayName: 'agent-device',
      tags: { [RUNCLOUD_LEASE_TAG]: leaseTagValue(lease.leaseId) },
      idempotencyKey: leaseIdempotencyKey(lease.leaseId),
      inactivityTimeout: inactivityTimeout === 'none' ? null : inactivityTimeout,
      ...(this.options.hardTimeout ? { hardTimeout: this.options.hardTimeout } : {}),
    } as Parameters<RunCloudApi['ios']['create']>[0];
  }

  /** A queued session is read again until it is active, ends, or the allocation's time runs out. */
  private async untilActive(
    api: RunCloudApi,
    platform: RunCloudPlatform,
    session: SimulatorSession,
    context?: LeaseLifecycleContext,
  ): Promise<SimulatorSession> {
    const by = Math.min(Date.now() + READY_WAIT_MS, context?.deadline ?? Number.POSITIVE_INFINITY);
    let current = session;
    for (;;) {
      if (current.status === 'active') return current;
      if (ENDED_STATES.has(current.status)) {
        throw new AppError(
          'COMMAND_FAILED',
          `run.cloud's session did not start (${current.status}).`,
          {
            runCloudSessionId: current.id,
          },
        );
      }
      if (Date.now() >= by) {
        throw new AppError(
          'COMMAND_FAILED',
          `run.cloud's session was not active in time (${current.status}).`,
          {
            runCloudSessionId: current.id,
            hint: 'Every simulator may be in use; try again in a few minutes.',
          },
        );
      }
      await sleep(this.readyPollMs, undefined, context?.signal ? { signal: context.signal } : {});
      const id = current.id;
      current = await runCloudCall('read', async () => await api[platform].get(id));
    }
  }

  /**
   * Releases what a failed or abandoned allocation started. When the create's answer never came (an
   * abort, a lost answer or a 5xx), the session run.cloud may have made carries the lease's tag and is
   * found by it; a create run.cloud refused with a 4xx started nothing. A session that cannot be
   * released, or one the tag lookup never found, is named in the error, so it is never left unmentioned.
   */
  private async releaseUnallocated(
    api: RunCloudApi,
    platform: RunCloudPlatform,
    lease: DeviceLease,
    sessionId: string | undefined,
    error: unknown,
  ): Promise<unknown> {
    const refusedCreate =
      sessionId === undefined &&
      error instanceof AppError &&
      typeof error.details?.status === 'number' &&
      error.details.status < 500;
    // A create run.cloud refused started nothing; a session that was released leaves nothing either.
    // Both tell the daemon so, so it does not ask for a release (with a key run.cloud may have refused).
    if (refusedCreate) return releaseConfirmed(error);
    const tagValue = leaseTagValue(lease.leaseId);
    const tag = `${RUNCLOUD_LEASE_TAG}=${tagValue}`;
    try {
      if (sessionId) {
        await this.stopSession(platform, sessionId);
        return releaseConfirmed(error);
      }
      const live = await this.sessionsTagged(api, platform, tagValue, true);
      for (const session of live) await this.stopSession(platform, session.id);
      return live.length > 0
        ? releaseConfirmed(error)
        : notReleased(error, `the session tagged ${tag}, if run.cloud made one`);
    } catch (releaseError) {
      return notReleased(error, sessionId ?? `the session tagged ${tag}`, releaseError);
    }
  }

  /** The live sessions carrying one lease's tag; an empty answer may be asked again once, after a wait. */
  private async sessionsTagged(
    api: RunCloudApi,
    platform: RunCloudPlatform,
    tagValue: string,
    retryEmpty = false,
  ): Promise<SimulatorSession[]> {
    const read = async () =>
      (
        await runCloudCall(
          'list',
          async () =>
            // `all`: a session still provisioning is not active yet, and is released all the same.
            await api[platform].list({
              all: true,
              tags: { [RUNCLOUD_LEASE_TAG]: tagValue },
            }),
        )
      ).filter((session) => !ENDED_STATES.has(session.status));
    const sessions = await read();
    if (sessions.length > 0 || !retryEmpty) return sessions;
    await sleep(this.tagRetryMs);
    return await read();
  }

  private async heartbeat(lease: DeviceLease): Promise<Record<string, unknown> | undefined> {
    const session = this.sessions.get(lease.leaseId);
    if (!session || !this.api) return undefined;
    const api = this.api;
    try {
      await runCloudCall(
        'keep alive',
        async () => await api[session.platform].keepAlive(session.sessionId),
      );
    } catch (error) {
      const attachment = this.options.attachment;
      const tokenEnded =
        attachment &&
        !this.options.hosted &&
        error instanceof AppError &&
        error.details?.runCloudCode === 'invalid_session_token';
      if (!isEndedSessionError(error) && !tokenEnded) throw error;
      // Retire the local lease when the remote device or its credential is gone.
      this.sessions.delete(lease.leaseId);
      throw new AppError(
        'COMMAND_FAILED',
        tokenEnded
          ? 'The run.cloud session URL has expired or is no longer valid.'
          : 'run.cloud ended the session behind this lease.',
        {
          reason: LEASE_REASONS.instanceEnded.reason,
          runCloudSessionId: session.sessionId,
          hint: attachment
            ? 'Get an active booking URL from the session owner, then restart the daemon.'
            : 'Run the command again; it starts a new session.',
        },
        error,
      );
    }
    return { runCloudSessionId: session.sessionId };
  }

  private async release(lease: DeviceLease): Promise<Record<string, unknown> | undefined> {
    const session = this.sessions.get(lease.leaseId);
    if (this.options.attachment) {
      this.sessions.delete(lease.leaseId);
      return session ? { runCloudSessionId: session.sessionId } : undefined;
    }
    if (session) {
      // Forgotten only once released, so a release that failed can be retried for the same session.
      await this.stopSession(session.platform, session.sessionId);
      this.sessions.delete(lease.leaseId);
      return { runCloudSessionId: session.sessionId };
    }
    // A lease this daemon lost track of (a restart): its session carries the lease's tag.
    const platform = this.platformOf(lease);
    if (!platform) return undefined;
    const api = this.requireApi();
    const live = await this.sessionsTagged(api, platform, leaseTagValue(lease.leaseId));
    for (const found of live) await this.stopSession(platform, found.id);
    return live.length > 0
      ? { runCloudSessionId: live[0]!.id, runCloudSessionCount: live.length }
      : undefined;
  }

  /**
   * Releases the session a rental a previous daemon journaled: by its session id when the create
   * answered, else by the tag the lease's create carried. True only once no session is left: run.cloud
   * no longer has it (404), it was released, or no live session carries the tag after a create sent
   * when the rental started can no longer add one. Until then the answer is false, and the daemon
   * asks again later.
   */
  private async recoverRental(
    lease: DeviceLease,
    { reconciliationKey, instanceId }: ProviderRentalIdentity,
    recordInstance: (instanceId: string) => void,
  ): Promise<boolean> {
    const platform = this.platformOf(lease);
    if (!platform) return false;
    if (this.options.attachment) return true;
    if (instanceId) {
      await this.stopSession(platform, instanceId);
      return true;
    }
    if (!reconciliationKey) return false;
    const api = this.requireApi();
    // The lease's idempotency key lets its create make one session at most.
    const live = await this.sessionsTagged(api, platform, reconciliationKey);
    for (const session of live) {
      recordInstance(session.id);
      await this.stopSession(platform, session.id);
    }
    if (live.length > 0) return true;
    // A create still in flight when the daemon stopped may store its session late.
    const started = Math.max(lease.createdAt, lease.heartbeatAt);
    return Date.now() - started >= this.createSettleMs;
  }

  /** Releases one session; one run.cloud no longer has (404) is already released. */
  private async stopSession(platform: RunCloudPlatform, sessionId: string): Promise<void> {
    const api = this.requireApi();
    try {
      await runCloudCall('release', async () => await api[platform].delete(sessionId));
    } catch (error) {
      if (error instanceof AppError && error.details?.status === 404) return;
      throw error;
    }
  }

  private platformOf(lease: DeviceLease): RunCloudPlatform | undefined {
    return lease.leaseProvider === this.provider
      ? platformForLeaseBackend(lease.backend)
      : undefined;
  }

  private requireApi(): RunCloudApi {
    if (this.api) return this.api;
    throw new AppError(
      'UNAUTHORIZED',
      'run.cloud needs RUN_CLOUD_API_KEY, a run.cloud API key, in the environment the daemon started with.',
      {
        hint: 'Create an API key at https://run.cloud/dashboard/keys, export it, then run `agent-device daemon stop`.',
      },
    );
  }

  private sessionFor(device: DeviceInfo): RunCloudSession | undefined {
    const parsed = parseRunCloudDeviceId(device.id);
    const session = parsed ? this.sessions.get(parsed.leaseId) : undefined;
    return session && session.platform === parsed?.platform ? session : undefined;
  }
}

const ENDED_SESSION_CODES = new Set([
  'active_session_not_found',
  'simulator_gone',
  'simulator_session_ended',
]);

/** Whether run.cloud answered that the session is gone, rather than that it could not be reached. */
function isEndedSessionError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const { status, runCloudCode } = error.details ?? {};
  return (
    (typeof runCloudCode === 'string' && ENDED_SESSION_CODES.has(runCloudCode)) ||
    status === 404 ||
    status === 410
  );
}

/** The allocation's error, marked so the daemon knows the allocation left no session behind. */
function releaseConfirmed(error: unknown): unknown {
  if (error instanceof AppError) error.details = { ...error.details, releaseStatus: 'confirmed' };
  return error;
}

/** The allocation's error, naming the session it may have left running. */
function notReleased(error: unknown, session: string, releaseError?: unknown): unknown {
  const details = {
    runCloudSessionNotReleased: session,
    ...(releaseError === undefined
      ? {}
      : {
          releaseError: releaseError instanceof Error ? releaseError.message : String(releaseError),
        }),
  };
  if (error instanceof AppError) {
    error.details = { ...error.details, ...details };
    return error;
  }
  return new AppError(
    'COMMAND_FAILED',
    `The run.cloud allocation failed and ${session} could not be released; release it in the run.cloud dashboard.`,
    details,
    error,
  );
}

/** A stable owner instance per account and address, without the key itself in it. */
function resolveRuntimeInstance(
  options: Pick<RunCloudRuntimeOptions, 'apiKey' | 'baseUrl' | 'runtimeInstance'>,
): string {
  if (options.runtimeInstance !== undefined) {
    const explicit = options.runtimeInstance.trim();
    if (!explicit) throw new TypeError('run.cloud runtimeInstance must be a non-empty string');
    return explicit;
  }
  const principal = JSON.stringify({
    provider: RUNCLOUD_PROVIDER,
    // The address the client sends requests to: `https://api.run.cloud/` is `https://api.run.cloud`.
    base: (options.baseUrl ?? RUNCLOUD_DEFAULT_API_URL).replace(/\/+$/, ''),
    apiKey: options.apiKey,
  });
  return `principal-${scryptSync(principal, 'agent-device:runcloud-runtime-owner:v1', 32, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex')}`;
}

const execFileAsync = promisify(execFile);

type PackedApp = { file: string; filename: string; cleanup(): Promise<void> };

/**
 * The file run.cloud installs. Android: an `.apk`. iOS: a `.zip` or `.tar.gz` as it is, or a
 * Simulator `.app` directory packed into a `.tar.gz`. An `.ipa` is built for a physical iPhone and
 * refused.
 */
export async function packRunCloudApp(
  platform: RunCloudPlatform,
  installablePath: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<PackedApp> {
  const stat = await fs.promises.stat(installablePath).catch(() => undefined);
  if (!stat) throw new AppError('INVALID_ARGS', `No app at ${installablePath}.`);
  const name = path.basename(installablePath.replace(/\/+$/, ''));
  const asIs = (filename: string): PackedApp => ({
    file: installablePath,
    filename,
    cleanup: async () => {},
  });
  if (platform === 'android') {
    if (stat.isFile() && /\.apk$/i.test(name)) return asIs(name);
    throw new AppError(
      'INVALID_ARGS',
      `${name} is not an .apk; run.cloud Android emulators install .apk files.`,
      {
        hint: /\.aab$/i.test(name)
          ? 'Build an .apk, for example with bundletool build-apks --mode=universal.'
          : undefined,
      },
    );
  }
  if (stat.isFile()) {
    if (/\.ipa$/i.test(name)) {
      throw new AppError(
        'INVALID_ARGS',
        'An .ipa is built for a physical iPhone; run.cloud runs iOS Simulators and needs a Simulator .app.',
        {
          hint: 'Build with xcodebuild -sdk iphonesimulator; the .app is under Build/Products/Debug-iphonesimulator.',
        },
      );
    }
    if (/\.(zip|tar\.gz)$/i.test(name)) return asIs(name);
    if (/\.tgz$/i.test(name)) return asIs(name.replace(/\.tgz$/i, '.tar.gz'));
    throw new AppError('INVALID_ARGS', `${name} is not a Simulator .app, .zip or .tar.gz.`);
  }
  if (!/\.app$/i.test(name)) {
    throw new AppError('INVALID_ARGS', `${name} is not a Simulator .app.`);
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-device-runcloud-'));
  const cleanup = async () => await fs.promises.rm(dir, { recursive: true, force: true });
  const file = path.join(dir, `${name}.tar.gz`);
  const resolved = path.resolve(installablePath.replace(/\/+$/, ''));
  try {
    await execFileAsync(
      'tar',
      ['-czf', file, '-C', path.dirname(resolved), path.basename(resolved)],
      {
        env: { ...env, COPYFILE_DISABLE: '1' },
      },
    );
  } catch (error) {
    await cleanup();
    throw new AppError('COMMAND_FAILED', `Could not pack ${name} for run.cloud.`, undefined, error);
  }
  return { file, filename: `${name}.tar.gz`, cleanup };
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
