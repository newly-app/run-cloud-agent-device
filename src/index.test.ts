import fs from 'node:fs';
import { expect, test } from 'vitest';
import type { ProviderPluginHost } from 'agent-device/plugins';
import { AppError } from '@agent-device/kernel/errors';
import { resolveProviderPlugins, startProviderRegistry } from '@agent-device/plugins/registry';
import runcloud from './index.ts';
import { resolveRunCloudConnection, verifyRunCloudConnection } from './connection.ts';

const host = (env: Record<string, string | undefined>): ProviderPluginHost => ({
  env,
  options: {},
  clientVersion: '0.0.0-test',
  diagnostics: { emit: () => {} },
  createError: (code, message, details) => new AppError(code, message, details),
  runHostCommand: async () => ({ stdout: '' }),
});
const KEY = { RUN_CLOUD_API_KEY: 'rc_test' };
/** The plugin's one contribution: the run.cloud provider. */
const provider = (plugin = runcloud()) => plugin.contributes[0];

test('the plugin declares itself as agent-device plugin API version 3 expects, reading the SDK variables', () => {
  const plugin = runcloud();
  expect(plugin.apiVersion).toBe(3);
  expect(plugin.contributes).toHaveLength(1);
  expect(provider(plugin)).toMatchObject({
    kind: 'provider',
    provider: 'runcloud',
    credentials: {
      variables: [
        'RUN_CLOUD_API_KEY',
        'RUN_CLOUD_API_TOKEN',
        'RUN_CLOUD_CI_ENVIRONMENT_TOKEN',
        'RUN_CLOUD_API_URL',
      ],
    },
  });
  expect(provider(plugin).connection?.capabilities).toMatchObject({
    leaseKind: 'direct-device-provider',
    requiresRemoteDaemon: false,
    supportsDeferredAppSelection: false,
    usesCloudWebDriverLease: false,
  });
  expect(provider(runcloud({ apiKey: 'rc_x' })).credentials.variables).toEqual([
    'RUN_CLOUD_API_TOKEN',
    'RUN_CLOUD_API_URL',
  ]);
  expect(
    provider(runcloud({ apiKey: 'rc_x', baseUrl: 'https://x.test' })).credentials.variables,
  ).toEqual(['RUN_CLOUD_API_TOKEN']);
});

test('package.json claims what the factory returns, as agent-device checks before and after the import', () => {
  const manifest = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { 'agent-device'?: unknown };
  const plugin = runcloud();
  expect(manifest['agent-device']).toEqual({
    apiVersion: plugin.apiVersion,
    provider: provider(plugin).provider,
  });
});

test("agent-device's own registry validates the plugin and registers its runtime, with or without a key", async () => {
  for (const env of [KEY, {}]) {
    const resolved = await resolveProviderPlugins([
      {
        source: 'store',
        package: '@run-cloud/agent-device',
        declaredClaims: [{ kind: 'provider', id: 'runcloud' }],
        load: () => runcloud(),
      },
    ]);
    const registry = await startProviderRegistry(resolved, { env, cwd: '/tmp' });
    expect(registry.inventory.map((entry) => [entry.provider, entry.state])).toEqual([
      ['runcloud', 'active'],
    ]);
    expect(registry.registrations[0]?.platformModule.owner).toMatchObject({
      kind: 'provider-runtime',
      provider: 'runcloud',
    });
    await registry.close();
  }
});

test('connect resolves a profile without starting a session, and refuses what run.cloud cannot serve', async () => {
  const connection = provider().connection!;
  const context = (flags: Record<string, unknown>, env: Record<string, string | undefined> = KEY) =>
    ({ flags, env, cwd: '/tmp', stateDir: '/tmp', host: host(env) }) as never;
  expect(await connection.resolve(context({}))).toEqual({
    profile: { leaseProvider: 'runcloud', platform: 'ios' },
  });
  expect(
    await connection.resolve(context({ platform: 'ios', device: 'ipad', providerOsVersion: '26' })),
  ).toEqual({
    profile: {
      leaseProvider: 'runcloud',
      platform: 'ios',
      device: 'iPad (A16)',
      providerOsVersion: '26',
    },
  });
  expect(await connection.resolve(context({ platform: 'android', device: 'pixel' }))).toEqual({
    profile: { leaseProvider: 'runcloud', platform: 'android', device: 'pixel' },
  });
  for (const flags of [
    { platform: 'macos' },
    { providerApp: 'bs://x' },
    { platform: 'android', providerOsVersion: '16' },
    { device: 'galaxy-fold' },
  ]) {
    await expect(async () => await connection.resolve(context(flags))).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
  }
  await expect(async () => await connection.resolve(context({}, {}))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringMatching(/RUN_CLOUD_API_KEY/),
  });
});

test('verify lists sessions at the address the options or RUN_CLOUD_API_URL name, and a refused key is UNAUTHORIZED', async () => {
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  let status = 200;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const auth = new Headers(input instanceof Request ? input.headers : init?.headers).get(
      'authorization',
    );
    requests.push(`${url.origin}${url.pathname} ${auth}`);
    return status === 200
      ? Response.json([])
      : Response.json({ error: 'Invalid API key.', code: 'unauthorized' }, { status });
  }) as typeof fetch;
  try {
    const verified = await provider(
      runcloud({ baseUrl: 'https://staging.run.test' }),
    ).connection!.verify({
      flags: { device: 'ipad' },
      env: KEY,
      host: host(KEY),
    } as never);
    expect(verified).toMatchObject({
      provider: 'runcloud',
      service: 'run.cloud',
      device: { status: 'deferred', name: 'iPad (A16)', platform: 'ios' },
      app: { status: 'missing' },
    });
    const env = { RUN_CLOUD_API_TOKEN: 'rc_token', RUN_CLOUD_API_URL: 'https://dev.run.test/' };
    await provider().connection!.verify({
      flags: { platform: 'android' },
      env,
      host: host(env),
    } as never);
    status = 401;
    await expect(
      provider(runcloud({ apiKey: 'rc_wrong' })).connection!.verify({
        flags: {},
        env: {},
        host: host({}),
      } as never),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', details: { status: 401 } });
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(requests).toEqual([
    'https://staging.run.test/run-cloud/ios Bearer rc_test',
    'https://dev.run.test/run-cloud/android Bearer rc_token',
    'https://api.run.cloud/run-cloud/ios Bearer rc_wrong',
  ]);
});

test.each(['url', 'token'])(
  'connect accepts the booking %s in RUN_CLOUD_API_TOKEN and infers the platform',
  async (kind) => {
    const claims = Buffer.from(
      JSON.stringify({
        aud: 'serve-sim',
        scope: 'serve-sim.embed',
        project_id: 'run-cloud:android:rc_android_1',
      }),
    ).toString('base64url');
    const token = `eyJhbGciOiJIUzI1NiJ9.${claims}.synthetic`;
    const env = {
      ...KEY,
      RUN_CLOUD_API_URL: 'https://api.example.test',
      RUN_CLOUD_API_TOKEN:
        kind === 'url'
          ? `https://viewer.example.test/?project_id=run-cloud%3Aandroid%3Arc_android_1&device=pixel&token=${token}`
          : token,
    };
    const flags = { json: false, help: false, version: false };
    const response = await verifyRunCloudConnection({
      flags,
      env,
      fetch: async (input, init) => {
        expect(String(input)).toBe('https://api.example.test/run-cloud/android/rc_android_1');
        expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`);
        return Response.json({
          id: 'rc_android_1',
          platform: 'android',
          status: 'active',
          model: 'pixel',
        });
      },
    });
    expect(response.device).toMatchObject({ platform: 'android', name: 'pixel' });
    expect(resolveRunCloudConnection({ flags, env })).toEqual({
      profile: { leaseProvider: 'runcloud', platform: 'android' },
    });
    expect(() =>
      resolveRunCloudConnection({
        flags,
        env: { ...env, RUN_CLOUD_API_TOKEN: 'https://viewer.example.test/?token=secret' },
      }),
    ).toThrow(/signed run.cloud booking URL/);
    expect(() =>
      resolveRunCloudConnection({
        flags: { ...flags, platform: 'ios' },
        env,
      }),
    ).toThrow(/android session/);
  },
);
