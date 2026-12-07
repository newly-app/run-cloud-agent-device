import { AppError } from '@agent-device/kernel/errors';
import type { RunCloudSessionAttachment } from './client.ts';
import type { RunCloudPlatform } from './device.ts';

// Kept free of `@run-cloud/sdk` so the plugin entry can inspect a hosted attachment without loading it.

/**
 * A signed booking URL or its session token as the booked session it selects. Undefined for a value
 * that is not a session token at all, such as an account API key; a booking URL that does not hold a
 * valid one is refused.
 */
export function parseRunCloudAttachment(value: string): RunCloudSessionAttachment | undefined {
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

/**
 * The API address the key is sent to: https, or plain http only to this machine (a local stand-in),
 * so the key never crosses a network unencrypted.
 */
export function requireSecureApiUrl(value: string, name = 'RUN_CLOUD_API_URL'): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('INVALID_ARGS', `${name} is not a URL: ${value}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new AppError(
      'INVALID_ARGS',
      `${name} must be an https address (got ${url.protocol}//${url.host}); the API key is sent to it.`,
    );
  }
  return value.replace(/\/+$/, '');
}
