import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import type { AttachmentInput, ProviderPluginHost } from 'agent-device/plugins';
import type { DeviceLease } from '@agent-device/contracts/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveProviderPlugins, startProviderRegistry } from '@agent-device/plugins/registry';
import runcloud from './index.ts';
import { resolveRunCloudConnection, verifyRunCloudConnection } from './connection.ts';
import { fakeRunCloud, type FakeRunCloudOptions } from './fake-runcloud.fixtures.ts';
import { bindHostedRunCloudAttachment } from './hosted-attachment.ts';
import type { RunCloudRuntime } from './runtime.ts';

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

/** A synthetic booked-session token: run.cloud's claims, an unchecked signature. */
const sessionToken = (platform: 'ios' | 'android', sessionId: string) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
    JSON.stringify({
      aud: 'serve-sim',
      scope: 'serve-sim.embed',
      project_id: `run-cloud:${platform}:${sessionId}`,
    }),
  ).toString('base64url')}.synthetic`;
const sessionUrl = (platform: 'ios' | 'android', sessionId: string) =>
  `https://viewer.example.test/?project_id=run-cloud%3A${platform}%3A${sessionId}&token=${sessionToken(platform, sessionId)}`;
const booking = (overrides: Partial<AttachmentInput> = {}): AttachmentInput => ({
  // Device Router's own booking id, which is not the run.cloud session id.
  sessionId: 'dr_booking_1',
  platform: 'android',
  expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  token: sessionToken('android', 'rc_android_7'),
  data: {},
  ...overrides,
});
const hosted = () => provider().hostedAttachment!;
const attachedLease: DeviceLease = {
  leaseId: 'hosted',
  tenantId: 't',
  runId: 'r',
  backend: 'android-instance',
  leaseProvider: 'runcloud',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
};

test.each(['url', 'token'] as const)(
  'a hosted attachment with the booking %s is inspected by the run.cloud session in the token',
  (kind) => {
    for (const platform of ['ios', 'android'] as const) {
      const token =
        kind === 'url'
          ? sessionUrl(platform, `rc_${platform}_7`)
          : sessionToken(platform, `rc_${platform}_7`);
      expect(hosted().inspect(booking({ platform, token }))).toEqual({
        target: 'mobile',
        assignment: `run-cloud:${platform}:rc_${platform}_7`,
      });
    }
    // A renewal carries a new token and expiry for the same session: the same assignment.
    expect(
      hosted().inspect(
        booking({
          token: `${sessionToken('android', 'rc_android_7')}renewed`,
          expiresAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        }),
      ).assignment,
    ).toBe('run-cloud:android:rc_android_7');
  },
);

test('a hosted attachment ignores data keys other than apiUrl and accepts an https or loopback apiUrl', () => {
  const accepted: AttachmentInput['data'][] = [
    { region: 'eu', router: { id: 1 }, tags: ['a'] },
    { apiUrl: 'https://api.example.test/', extra: null },
    { apiUrl: 'http://127.0.0.1:8787' },
  ];
  for (const data of accepted) {
    expect(hosted().inspect(booking({ data })).assignment).toBe('run-cloud:android:rc_android_7');
  }
});

test('a hosted attachment refuses a token that is not a run.cloud session, another platform, or a bad apiUrl', async () => {
  const refused: AttachmentInput[] = [
    booking({ token: 'rc_live_account_key' }),
    booking({ token: 'https://viewer.example.test/?token=not-a-jwt' }),
    booking({ token: sessionUrl('android', 'rc_android_7').replace('https:', 'http:') }),
    booking({ platform: 'ios' }),
    booking({ platform: 'ios', token: sessionUrl('android', 'rc_android_7') }),
    booking({ data: { apiUrl: 'http://api.run.cloud' } }),
    booking({ data: { apiUrl: 'https://user:secret@api.run.cloud' } }),
    booking({ data: { apiUrl: 'not a url' } }),
    booking({ data: { apiUrl: 42 } }),
    booking({ data: { apiUrl: null } }),
  ];
  for (const input of refused) {
    expect(() => hosted().inspect(input)).toThrow(AppError);
    await expect(hosted().bind(host({}), input)).rejects.toBeInstanceOf(AppError);
  }
  expect(() => hosted().inspect(booking({ platform: 'ios' }))).toThrow(/android session/);
});

test('bind refuses an expired attachment', async () => {
  for (const expiresAt of [new Date(Date.now() - 1_000).toISOString(), 'not a date']) {
    await expect(hosted().bind(host({}), booking({ expiresAt }))).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'cloud_attachment_token_rejected' },
    });
  }
});

test('bind makes no request and reads no credential from the environment; the runtime drives the booked session at data.apiUrl and never releases it', async () => {
  const requests: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(`${request.method} ${request.url} ${request.headers.get('authorization')}`);
    return Response.json({
      id: 'rc_android_7',
      platform: 'android',
      status: 'active',
      model: 'pixel',
    });
  }) as typeof fetch;
  const env = {
    RUN_CLOUD_API_KEY: 'rc_ambient_key',
    RUN_CLOUD_API_TOKEN: sessionToken('android', 'rc_android_ambient'),
    RUN_CLOUD_API_URL: 'https://ambient.example.test',
  };
  const token = sessionUrl('android', 'rc_android_7');
  try {
    const setup = await hosted().bind(
      host(env),
      booking({ token, data: { apiUrl: 'https://api.example.test', router: 'x' } }),
    );
    expect(requests).toEqual([]);
    const runtime = setup.runtime as RunCloudRuntime;
    expect(
      await runtime.leaseLifecycle.allocate!(attachedLease, { flags: {} } as never),
    ).toMatchObject({ runCloudSessionId: 'rc_android_7' });
    expect(await runtime.leaseLifecycle.release!(attachedLease)).toMatchObject({
      release: 'confirmed',
    });
    await runtime.shutdown!();
    await setup.dispose?.();
    expect(requests).toEqual([
      `GET https://api.example.test/run-cloud/android/rc_android_7 Bearer ${sessionToken('android', 'rc_android_7')}`,
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the hosted runtime never deletes the booked session, and shuts down when the attachment expires', async () => {
  const fake = fakeRunCloud();
  const booked = await fake.api.android.create({});
  const expiresAt = Date.now() + 60_000;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const setup = await bindHostedRunCloudAttachment(
      host({}),
      booking({
        token: sessionToken('android', booked.id),
        expiresAt: new Date(expiresAt).toISOString(),
      }),
      { api: fake.api },
    );
    const runtime = setup.runtime as RunCloudRuntime;
    const shutdown = vi.spyOn(runtime, 'shutdown');
    await runtime.leaseLifecycle.allocate!(attachedLease, { flags: {} } as never);
    await runtime.leaseLifecycle.heartbeat!(attachedLease);
    await runtime.leaseLifecycle.release!(attachedLease);
    await runtime.leaseLifecycle.allocate!(attachedLease, { flags: {} } as never);
    expect(await runtime.leaseLifecycle.recoverRental!(attachedLease, {}, () => {})).toBe(true);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(shutdown).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(fake.called('delete')).toHaveLength(0);
    expect(fake.called('create')).toHaveLength(1);
    expect(fake.sessions.get(booked.id)?.status).toBe('active');
    await setup.dispose?.();

    // A runtime disposed before it expires never shuts down on the timer.
    const early = await bindHostedRunCloudAttachment(
      host({}),
      booking({
        token: sessionToken('android', booked.id),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      { api: fake.api },
    );
    const earlyShutdown = vi.spyOn(early.runtime as RunCloudRuntime, 'shutdown');
    await early.dispose?.();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(earlyShutdown).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test('a hosted attachment allocates with the --device and --os flags `connect cloud` booked it from', async () => {
  const fake = fakeRunCloud();
  const booked = await fake.api.ios.create({});
  const setup = await bindHostedRunCloudAttachment(
    host({}),
    booking({ platform: 'ios', token: sessionToken('ios', booked.id) }),
    { api: fake.api },
  );
  const runtime = setup.runtime as RunCloudRuntime;
  const flags = { platform: 'ios', device: 'iphone-17e', providerOsVersion: 'iOS 26' };
  await expect(
    runtime.leaseLifecycle.allocate!({ ...attachedLease, backend: 'ios-instance' }, {
      flags,
    } as never),
  ).resolves.toMatchObject({ runCloudSessionId: booked.id });
  await setup.dispose?.();
});

test('a booking token run.cloud rejects before it expires fails allocation, heartbeat and commands with the reason that renews it', async () => {
  const options: FakeRunCloudOptions = {};
  const fake = fakeRunCloud(options);
  const booked = await fake.api.android.create({});
  const setup = await bindHostedRunCloudAttachment(
    host({}),
    booking({ token: sessionToken('android', booked.id) }),
    { api: fake.api },
  );
  const runtime = setup.runtime as RunCloudRuntime;
  await runtime.leaseLifecycle.allocate!(attachedLease, { flags: {} } as never);
  const [device] =
    (await runtime.deviceInventoryProvider({ leaseProvider: 'runcloud', leaseId: 'hosted' })) ?? [];
  // A parked session resumed with a new token: run.cloud refuses the old one before expiresAt.
  options.rejectToken = true;
  const rejected = {
    code: 'UNAUTHORIZED',
    details: {
      reason: 'cloud_attachment_token_rejected',
      runCloudCode: 'invalid_session_token',
      hint: "run.cloud rejected the booking's token; run the same `agent-device connect cloud` again to renew it.",
    },
  };
  await expect(runtime.leaseLifecycle.heartbeat!(attachedLease)).rejects.toMatchObject(rejected);
  await expect(runtime.getInteractor(device!)!.open('demo://item/1')).rejects.toMatchObject(
    rejected,
  );
  await runtime.leaseLifecycle.release!(attachedLease);
  await expect(
    runtime.leaseLifecycle.allocate!(attachedLease, { flags: {} } as never),
  ).rejects.toMatchObject(rejected);
  await setup.dispose?.();
});
