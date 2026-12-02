import { Client, type SimulatorClient, type SimulatorSession } from '@run-cloud/sdk';
import { AppError } from '@agent-device/kernel/errors';
import type { RunCloudPlatform } from './device.ts';

export const RUNCLOUD_DEFAULT_API_URL = 'https://api.run.cloud';

/**
 * App launch and terminate, added to `@run-cloud/sdk` in 0.68.0. Typed here rather than taken from the
 * SDK so the plugin compiles against an older SDK too, and refuses the two calls clearly at run time.
 */
export type RunCloudAppLifecycle = {
  launchApp(
    id: string,
    bundleId: string,
    options?: { arguments?: string[]; terminateRunning?: boolean; signal?: AbortSignal },
  ): Promise<unknown>;
  terminateApp(id: string, bundleId: string, options?: { signal?: AbortSignal }): Promise<unknown>;
};

/** The part of one platform's `SimulatorClient` this plugin calls. Tests stand a fake in for it. */
export type RunCloudSimulators = Pick<
  SimulatorClient,
  | 'create'
  | 'get'
  | 'list'
  | 'delete'
  | 'install'
  | 'openUrl'
  | 'keepAlive'
  | 'tap'
  | 'swipe'
  | 'gesture'
  | 'typeText'
  | 'pressKey'
  | 'pressButton'
  | 'rotate'
  | 'getClipboard'
  | 'setClipboard'
  | 'accessibilityTree'
  | 'screenshot'
> &
  Partial<RunCloudAppLifecycle>;

export type RunCloudApi = Readonly<Record<RunCloudPlatform, RunCloudSimulators>>;

export type RunCloudSessionAttachment = {
  platform: RunCloudPlatform;
  sessionId: string;
  token: string;
};

export async function readAttachedSession(
  api: RunCloudApi,
  attachment: RunCloudSessionAttachment,
): Promise<SimulatorSession> {
  const { platform, sessionId } = attachment;
  const session = await runCloudCall('attach', async () => await api[platform].get(sessionId));
  if (session.id !== sessionId || session.platform !== platform) {
    throw new AppError('COMMAND_FAILED', 'The run.cloud endpoint returned a different session.');
  }
  if (session.status !== 'active') {
    throw new AppError('COMMAND_FAILED', 'The run.cloud session has ended.', { status: 410 });
  }
  return session;
}

export type RunCloudApiOptions = Readonly<{
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}>;

/** One `@run-cloud/sdk` client, its key and address given explicitly rather than read from `process.env`. */
export function createRunCloudApi(options: RunCloudApiOptions): RunCloudApi {
  const client = new Client({
    apiKey: options.apiKey,
    apiUrl: requireSecureApiUrl(options.baseUrl ?? RUNCLOUD_DEFAULT_API_URL),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return { ios: client.ios, android: client.android };
}

/**
 * The API address the key is sent to: https, or plain http only to this machine (a local stand-in),
 * so the key never crosses a network unencrypted.
 */
export function requireSecureApiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('INVALID_ARGS', `RUN_CLOUD_API_URL is not a URL: ${value}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new AppError(
      'INVALID_ARGS',
      `RUN_CLOUD_API_URL must be an https address (got ${url.protocol}//${url.host}); the API key is sent to it.`,
    );
  }
  return value.replace(/\/+$/, '');
}

/** Runs one SDK call and answers its failure as the agent-device error a caller can act on. */
export async function runCloudCall<T>(action: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw runCloudFailure(action, error);
  }
}

type RunCloudErrorShape = Error & {
  status: number;
  detail?: string;
  code?: string;
  retryable?: boolean;
  requestId?: string;
  sessionId?: string;
  suggestedAction?: string;
};

function isRunCloudError(error: unknown): error is RunCloudErrorShape {
  return (
    error instanceof Error &&
    error.name === 'RunCloudError' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * run.cloud's failures as agent-device codes: a refused key is UNAUTHORIZED (the host names the
 * variable to fix), a request run.cloud found invalid is INVALID_ARGS, a route this run.cloud API does
 * not serve yet is UNSUPPORTED_OPERATION, and everything else is COMMAND_FAILED with run.cloud's own
 * code, request id and hint kept in the details.
 */
export function runCloudFailure(action: string, error: unknown): unknown {
  if (error instanceof AppError || isAbort(error)) return error;
  if (!isRunCloudError(error)) {
    if (error instanceof TypeError || error instanceof RangeError) {
      return new AppError(
        'INVALID_ARGS',
        `run.cloud ${action}: ${error.message}`,
        undefined,
        error,
      );
    }
    return new AppError(
      'COMMAND_FAILED',
      `run.cloud ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      error,
    );
  }
  const detail = error.detail ?? error.message;
  const details = {
    status: error.status,
    ...(error.code ? { runCloudCode: error.code } : {}),
    ...(error.requestId ? { requestId: error.requestId } : {}),
    ...(error.sessionId ? { runCloudSessionId: error.sessionId } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.suggestedAction ? { hint: error.suggestedAction } : {}),
  };
  // The API answers only through its public address; the key itself was never judged.
  if (error.status === 403 && error.code === 'edge_required') {
    return new AppError(
      'INVALID_ARGS',
      `run.cloud refused the address RUN_CLOUD_API_URL names: ${detail}`,
      {
        ...details,
        hint: "Point RUN_CLOUD_API_URL at run.cloud's public API, such as https://api.run.cloud.",
      },
      error,
    );
  }
  if (error.status === 401 || error.status === 403) {
    const sessionToken = error.code === 'invalid_session_token';
    return new AppError(
      'UNAUTHORIZED',
      `run.cloud refused the ${sessionToken ? 'session token' : 'API key'} (${error.status}): ${detail}`,
      {
        ...details,
        hint: sessionToken
          ? 'Get an active booking URL from the session owner, then restart the daemon.'
          : 'Set RUN_CLOUD_API_KEY to an API key from https://run.cloud/dashboard/keys, then run `agent-device daemon stop`.',
      },
      error,
    );
  }
  if (error.status === 404 && !error.code && /^app (launch|terminate)$/.test(action)) {
    return new AppError(
      'UNSUPPORTED_OPERATION',
      `This run.cloud API does not serve ${action} yet: ${detail}`,
      { ...details, hint: 'Open a deep link with `open <url>` until app launch is available.' },
      error,
    );
  }
  if (error.status === 400 || error.status === 422) {
    return new AppError('INVALID_ARGS', `run.cloud ${action}: ${detail}`, details, error);
  }
  return new AppError(
    'COMMAND_FAILED',
    `run.cloud ${action} failed (${error.status}): ${detail}`,
    details,
    error,
  );
}
