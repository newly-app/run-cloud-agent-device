import type { ProviderAgentDevicePlugin, ProviderPluginHost } from 'agent-device/plugins';
import { RUNCLOUD_BASE_URL_VARIABLE, RUNCLOUD_CREDENTIAL_VARIABLES } from './connection.ts';
import { RUNCLOUD_PROVIDER } from './device.ts';
import {
  bindHostedRunCloudAttachment,
  inspectHostedRunCloudAttachment,
} from './hosted-attachment.ts';

export type RunCloudPluginOptions = {
  /** Used instead of `RUN_CLOUD_API_KEY` when set. */
  apiKey?: string;
  /** run.cloud's API address; https://api.run.cloud unless `RUN_CLOUD_API_URL` or this says otherwise. */
  baseUrl?: string;
  /** How long a session may sit without commands before run.cloud closes it (`10m` by default; `none` turns it off). */
  inactivityTimeout?: string;
  /** The longest a session may run; run.cloud's default when left out. */
  hardTimeout?: string;
};

const loadConnection = async () => await import('./connection.ts');

/**
 * run.cloud as an agent-device provider: an iOS Simulator or Android emulator session per lease.
 * The key comes from `options.apiKey`, else the variables `@run-cloud/sdk` reads (`RUN_CLOUD_API_KEY`
 * first), and the address from `options.baseUrl`, else `RUN_CLOUD_API_URL`. The daemon fingerprints
 * only the variables the plugin still reads from the environment.
 */
function runcloud(options: RunCloudPluginOptions = {}): ProviderAgentDevicePlugin {
  const withOptions = (host: ProviderPluginHost): ProviderPluginHost =>
    options.apiKey || options.baseUrl
      ? {
          ...host,
          env: {
            ...host.env,
            ...(options.apiKey ? { [RUNCLOUD_CREDENTIAL_VARIABLES[0]]: options.apiKey } : {}),
            ...(options.baseUrl ? { [RUNCLOUD_BASE_URL_VARIABLE]: options.baseUrl } : {}),
          },
        }
      : host;
  return {
    apiVersion: 3,
    contributes: [
      {
        kind: 'provider',
        provider: RUNCLOUD_PROVIDER,
        credentials: {
          variables: [
            ...(options.apiKey
              ? [RUNCLOUD_CREDENTIAL_VARIABLES[1]]
              : RUNCLOUD_CREDENTIAL_VARIABLES),
            ...(options.baseUrl ? [] : [RUNCLOUD_BASE_URL_VARIABLE]),
          ],
        },
        connection: {
          capabilities: {
            leaseKind: 'direct-device-provider',
            requiresAppAttachment: false,
            requiresRemoteDaemon: false,
            supportsArtifacts: false,
            // A session starts empty and `install` fills it, so `open <bundle id>` allocates like any other
            // command and never passes the app as --provider-app.
            supportsDeferredAppSelection: false,
            supportsDirectPortReverse: false,
            usesCloudWebDriverLease: false,
          },
          resolve: async (context) =>
            (await loadConnection()).resolveRunCloudConnection({
              flags: context.flags,
              env: withOptions(context.host).env,
            }),
          verify: async (context) =>
            await (
              await loadConnection()
            ).verifyRunCloudConnection({
              flags: context.flags,
              env: withOptions(context.host).env,
            }),
        },
        // A session a booking service such as Callstack's Device Router booked with its own key.
        hostedAttachment: {
          inspect: (input) => inspectHostedRunCloudAttachment(input),
          bind: async (host, input) =>
            await bindHostedRunCloudAttachment(host, input, {
              ...(options.inactivityTimeout
                ? { inactivityTimeout: options.inactivityTimeout }
                : {}),
              ...(options.hardTimeout ? { hardTimeout: options.hardTimeout } : {}),
            }),
        },
        // No network and no session here: a lease starts its session on its first device command.
        setup: async (host) => {
          const env = withOptions(host).env;
          const [
            { readRunCloudApiKey, readRunCloudBaseUrl, readRunCloudAttachment },
            { createRunCloudRuntime },
          ] = await Promise.all([loadConnection(), import('./runtime.ts')]);
          const attachment = readRunCloudAttachment(env);
          const baseUrl = readRunCloudBaseUrl(env);
          const { runtime, platformModule } = createRunCloudRuntime({
            ...(attachment ? { attachment } : { apiKey: readRunCloudApiKey(env) }),
            baseUrl,
            clientVersion: host.clientVersion,
            ...(options.inactivityTimeout ? { inactivityTimeout: options.inactivityTimeout } : {}),
            ...(options.hardTimeout ? { hardTimeout: options.hardTimeout } : {}),
            env: host.env,
          });
          return { runtime, platformModule };
        },
      },
    ],
  };
}

export { runcloud as default };
