import type { AttachmentInput, PluginRuntimeSetup, ProviderPluginHost } from 'agent-device/plugins';
import { AppError } from '@agent-device/kernel/errors';
import { runCloudFailure, type RunCloudApi, type RunCloudSessionAttachment } from './client.ts';
import { parseRunCloudAttachment, requireSecureApiUrl } from './session-token.ts';
import type { RunCloudRuntimeOptions } from './runtime.ts';

/** agent-device renews the booking's token when a repeated `connect cloud` meets this reason. */
export const ATTACHMENT_REJECTED = 'cloud_attachment_token_rejected';
const MAX_TIMER_MS = 2_147_483_647;
const SHUTDOWN_RETRY_MS = 5_000;

export type HostedRunCloudAttachment = Readonly<{
  attachment: RunCloudSessionAttachment;
  /** `data.apiUrl`, when the booking service names a run.cloud API other than https://api.run.cloud. */
  baseUrl?: string;
}>;

/**
 * A session a booking service such as Callstack's Device Router booked with its own run.cloud key.
 * `token` is the session's signed URL or its token; the run.cloud session id comes from the token,
 * since `sessionId` is the service's own booking id. `data.apiUrl` may name the run.cloud API; other
 * `data` keys are the service's own and ignored.
 */
export function readHostedRunCloudAttachment(input: AttachmentInput): HostedRunCloudAttachment {
  const attachment = parseRunCloudAttachment(input.token.trim());
  if (!attachment) {
    throw new AppError('INVALID_ARGS', 'The attachment token is not a run.cloud session token.', {
      reason: ATTACHMENT_REJECTED,
    });
  }
  if (attachment.platform !== input.platform) {
    throw new AppError(
      'INVALID_ARGS',
      `The run.cloud session token is for an ${attachment.platform} session, not ${input.platform}.`,
      { reason: ATTACHMENT_REJECTED },
    );
  }
  const apiUrl = input.data.apiUrl;
  if (apiUrl === undefined) return { attachment };
  const parsed = typeof apiUrl === 'string' ? URL.parse(apiUrl) : null;
  if (typeof apiUrl !== 'string' || !parsed || parsed.username || parsed.password) {
    throw new AppError('INVALID_ARGS', 'The attachment data.apiUrl must be an https URL.', {
      reason: ATTACHMENT_REJECTED,
    });
  }
  return { attachment, baseUrl: requireSecureApiUrl(apiUrl, 'The attachment data.apiUrl') };
}

export function inspectHostedRunCloudAttachment(input: AttachmentInput) {
  const { attachment } = readHostedRunCloudAttachment(input);
  return {
    target: 'mobile',
    assignment: `run-cloud:${attachment.platform}:${attachment.sessionId}`,
  } as const;
}

/**
 * The runtime for the booked session, from the input alone: no credential from the environment, no
 * request, and no session started. The booking service owns the rental; the runtime never releases
 * it, and it shuts down when the token expires.
 */
export async function bindHostedRunCloudAttachment(
  host: ProviderPluginHost,
  input: AttachmentInput,
  options: Pick<RunCloudRuntimeOptions, 'inactivityTimeout' | 'hardTimeout' | 'api'> = {},
): Promise<PluginRuntimeSetup> {
  const { attachment, baseUrl } = readHostedRunCloudAttachment(input);
  const expiresAt = Date.parse(input.expiresAt);
  if (!(expiresAt > Date.now())) {
    throw new AppError('COMMAND_FAILED', 'The run.cloud attachment token has expired.', {
      reason: ATTACHMENT_REJECTED,
    });
  }
  const { createRunCloudRuntime } = await import('./runtime.ts');
  const { runtime, platformModule } = createRunCloudRuntime({
    attachment,
    ...(baseUrl ? { baseUrl } : {}),
    hosted: true,
    clientVersion: host.clientVersion,
    ...(options.inactivityTimeout ? { inactivityTimeout: options.inactivityTimeout } : {}),
    ...(options.hardTimeout ? { hardTimeout: options.hardTimeout } : {}),
    ...(options.api ? { api: options.api } : {}),
    env: withoutRunCloudVariables(host.env),
  });
  const cancelShutdown = shutdownAt(expiresAt, async () => await runtime.shutdown?.());
  return { runtime, platformModule, dispose: cancelShutdown };
}

/**
 * The booking's API: a session token run.cloud rejects, even before `expiresAt` (a parked session
 * resumed with a new token), fails with the reason that makes agent-device renew it on reconnect.
 */
export function renewingRejectedToken(api: RunCloudApi): RunCloudApi {
  const renewing = <T extends object>(simulators: T): T =>
    new Proxy(simulators, {
      get(target, name, receiver) {
        const value: unknown = Reflect.get(target, name, receiver);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          try {
            return await value.apply(target, args);
          } catch (error) {
            throw tokenRejection(error) ?? error;
          }
        };
      },
    });
  return { ios: renewing(api.ios), android: renewing(api.android) };
}

function tokenRejection(error: unknown): AppError | undefined {
  const failure = runCloudFailure('call', error);
  if (!(failure instanceof AppError) || failure.details?.runCloudCode !== 'invalid_session_token') {
    return undefined;
  }
  failure.details = {
    ...failure.details,
    reason: ATTACHMENT_REJECTED,
    hint: "run.cloud rejected the booking's token; run the same `agent-device connect cloud` again to renew it.",
  };
  return failure;
}

/** The environment the runtime packs apps with (PATH, locale), never a run.cloud credential. */
function withoutRunCloudVariables(
  env: ProviderPluginHost['env'],
): Readonly<Record<string, string | undefined>> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('RUN_CLOUD_')));
}

/** Calls `shutdown` once `at` passes, retrying a failure; the timer never keeps the process alive. */
function shutdownAt(at: number, shutdown: () => Promise<void>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const schedule = (ms: number) => {
    if (cancelled) return;
    timer = setTimeout(arm, ms);
    timer.unref();
  };
  const arm = () => {
    const remaining = at - Date.now();
    if (remaining > 0) return schedule(Math.min(remaining, MAX_TIMER_MS));
    shutdown().catch(() => schedule(SHUTDOWN_RETRY_MS));
  };
  arm();
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}
