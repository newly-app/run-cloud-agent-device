import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import type { DeviceLease } from '@agent-device/contracts/device';
import { fakeRunCloud, type FakeRunCloudOptions } from './fake-runcloud.fixtures.ts';
import { createRunCloudRuntime } from './runtime.ts';

const lease = (
  leaseId: string,
  backend: DeviceLease['backend'] = 'ios-instance',
  leaseProvider = 'runcloud',
): DeviceLease => ({
  leaseId,
  tenantId: 't',
  runId: 'r',
  backend,
  leaseProvider,
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});

function runtimeWith(fake: ReturnType<typeof fakeRunCloud>, extra: Record<string, unknown> = {}) {
  return createRunCloudRuntime({
    api: fake.api,
    clientVersion: '0.0.0-test',
    runtimeInstance: 'test',
    readyPollMs: 1,
    tagRetryMs: 1,
    ...extra,
  }).runtime;
}

const allocate = (runtime: ReturnType<typeof runtimeWith>, value: DeviceLease, flags = {}) =>
  runtime.leaseLifecycle.allocate!(value, { flags });

test('an attachment controls a booked device without renting it or deleting it', async () => {
  const fake = fakeRunCloud();
  const booked = await fake.api.android.create({});
  const runtime = runtimeWith(fake, {
    attachment: {
      platform: 'android',
      sessionId: booked.id,
      token: 'booking-token',
    },
  });
  const attachment = lease('attachment', 'android-instance');
  expect(await allocate(runtime, attachment)).toMatchObject({ runCloudSessionId: booked.id });
  await runtime.leaseLifecycle.heartbeat!(attachment);
  expect(fake.called('keepAlive')[0]?.args).toEqual([booked.id]);
  expect(await runtime.leaseLifecycle.release!(attachment)).toMatchObject({ release: 'confirmed' });
  expect(await allocate(runtime, attachment)).toMatchObject({ runCloudSessionId: booked.id });
  await runtime.shutdown!();

  expect(fake.called('create')).toHaveLength(1);
  expect(fake.called('list')).toHaveLength(0);
  expect(fake.called('delete')).toHaveLength(0);
  expect(fake.sessions.get(booked.id)?.status).toBe('active');

  fake.sessions.get(booked.id)!.status = 'released';
  await expect(allocate(runtime, attachment)).rejects.toMatchObject({
    details: { status: 410, releaseStatus: 'confirmed' },
  });
  expect(fake.called('create')).toHaveLength(1);
});

test('a booking URL run.cloud rejects ends the lease, and commands name the booking URL to get', async () => {
  const options: FakeRunCloudOptions = {};
  const fake = fakeRunCloud(options);
  const booked = await fake.api.android.create({});
  const runtime = runtimeWith(fake, {
    attachment: { platform: 'android', sessionId: booked.id, token: 'booking-token' },
  });
  const attachment = lease('attachment', 'android-instance');
  await allocate(runtime, attachment);
  const [device] =
    (await runtime.deviceInventoryProvider({ leaseProvider: 'runcloud', leaseId: 'attachment' })) ??
    [];
  const interactor = runtime.getInteractor(device!)!;
  options.rejectToken = true;
  const hint = 'Get an active booking URL from the session owner, then restart the daemon.';
  await expect(interactor.open('demo://item/1')).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    details: { runCloudCode: 'invalid_session_token', hint },
  });
  await expect(interactor.open('demo://item/1')).rejects.not.toMatchObject({
    details: { reason: 'cloud_attachment_token_rejected' },
  });
  await expect(runtime.leaseLifecycle.heartbeat!(attachment)).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: 'The run.cloud session URL has expired or is no longer valid.',
    details: { reason: 'provider-instance-ended', hint },
  });
});

test('a lease creates an iOS session under its own idempotency key and tag, waits for it, and its release deletes it', async () => {
  const fake = fakeRunCloud({ activeAfter: 2 });
  const runtime = runtimeWith(fake);
  const allocated = await allocate(runtime, lease('lease-a'), {
    device: 'ipad',
    providerOsVersion: '26',
  });
  expect(allocated).toMatchObject({
    runCloudSessionId: 'rc_ios_1',
    device: {
      id: 'runcloud:ios:lease-a',
      name: 'iPad (A16)',
      platform: 'apple',
      appleOs: 'ios',
      kind: 'simulator',
      osVersion: '26.5',
    },
  });
  expect(fake.called('create')[0]!.args[0]).toEqual({
    model: 'ipad',
    'runcloud:options': { deviceName: 'iPad (A16)', platformVersion: '26.5' },
    displayName: 'agent-device',
    tags: { 'agent-device-lease': 'lease-a' },
    idempotencyKey: 'agent-device-lease-lease-a',
    inactivityTimeout: '10m',
  });
  expect(fake.called('get')).toHaveLength(2);
  // The same lease again answers the same session; the inventory names it; it has an interactor.
  expect(await allocate(runtime, lease('lease-a'))).toMatchObject({
    runCloudSessionId: 'rc_ios_1',
  });
  expect(fake.called('create')).toHaveLength(1);
  const [device] =
    (await runtime.deviceInventoryProvider({ leaseProvider: 'runcloud', leaseId: 'lease-a' })) ??
    [];
  expect(device?.id).toBe('runcloud:ios:lease-a');
  expect(
    await runtime.deviceInventoryProvider({
      leaseProvider: 'runcloud',
      leaseId: 'lease-a',
      platform: 'android',
    }),
  ).toEqual([]);
  expect(
    await runtime.deviceInventoryProvider({ leaseProvider: 'limrun', leaseId: 'lease-a' }),
  ).toBeNull();
  expect(runtime.getInteractor(device!)).toBeDefined();
  await runtime.leaseLifecycle.heartbeat!(lease('lease-a'));
  expect(fake.called('keepAlive')[0]!.args).toEqual(['rc_ios_1']);
  await runtime.leaseLifecycle.release!(lease('lease-a'));
  expect(fake.called('delete')[0]!.args).toEqual(['rc_ios_1']);
  expect(runtime.getInteractor(device!)).toBeUndefined();
});

test('an Android lease asks for the pixel family by default and takes its timeouts from the options', async () => {
  const fake = fakeRunCloud();
  const runtime = runtimeWith(fake, { inactivityTimeout: 'none', hardTimeout: '30m' });
  const allocated = await allocate(runtime, lease('lease-b', 'android-instance'));
  expect(allocated).toMatchObject({
    device: {
      id: 'runcloud:android:lease-b',
      name: 'pixel',
      platform: 'android',
      kind: 'emulator',
    },
  });
  expect(fake.called('create')[0]).toMatchObject({
    platform: 'android',
    args: [{ model: 'pixel', inactivityTimeout: null, hardTimeout: '30m' }],
  });
  expect(fake.called('create')[0]!.args[0]).not.toHaveProperty('runcloud:options');
});

test('refused profile fields, an unknown device and an Android OS version never create a session', async () => {
  const fake = fakeRunCloud();
  const runtime = runtimeWith(fake);
  await expect(
    allocate(runtime, lease('lease-c'), { providerTimezone: 'UTC' }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    allocate(runtime, lease('lease-c'), { device: 'apple-watch' }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    allocate(runtime, lease('lease-c'), { providerOsVersion: '18' }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    allocate(runtime, lease('lease-c', 'android-instance'), { providerOsVersion: '16' }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(fake.calls).toHaveLength(0);
  expect(await allocate(runtime, lease('lease-d', 'ios-instance', 'limrun'))).toBeUndefined();
});

test('a create whose answer was lost is cleaned up by its tag; a create run.cloud refused started nothing', async () => {
  const lost = fakeRunCloud({ failCreate: { status: 502, afterCreating: true } });
  // The daemon reads `releaseStatus: 'confirmed'` as "nothing left to release" and asks for no release.
  await expect(allocate(runtimeWith(lost), lease('lease-e'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { releaseStatus: 'confirmed' },
  });
  expect(lost.called('list')[0]!.args[0]).toEqual({
    all: true,
    tags: { 'agent-device-lease': 'lease-e' },
  });
  expect(lost.called('delete')[0]!.args).toEqual(['rc_ios_1']);

  const refused = fakeRunCloud({
    failCreate: { status: 409, code: 'simulator_capacity_unavailable' },
  });
  await expect(allocate(runtimeWith(refused), lease('lease-f'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: {
      status: 409,
      runCloudCode: 'simulator_capacity_unavailable',
      releaseStatus: 'confirmed',
    },
  });
  expect(refused.called('list')).toHaveLength(0);
  // A key that stopped working after connect: the refusal stays UNAUTHORIZED and needs no release.
  const unauthorized = fakeRunCloud({ failCreate: { status: 401, code: 'unauthorized' } });
  await expect(allocate(runtimeWith(unauthorized), lease('lease-f2'))).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    details: { status: 401, releaseStatus: 'confirmed' },
  });
  expect(unauthorized.called('list')).toHaveLength(0);

  const nothing = fakeRunCloud({ failCreate: { status: 503 } });
  const unknown = await allocate(runtimeWith(nothing), lease('lease-g')).catch(
    (error: { details?: Record<string, unknown> }) => error,
  );
  expect(unknown).toMatchObject({
    details: { runCloudSessionNotReleased: expect.stringContaining('agent-device-lease=lease-g') },
  });
  expect((unknown as { details: Record<string, unknown> }).details.releaseStatus).toBeUndefined();
  expect(nothing.called('list')).toHaveLength(2);
});

test('a session that ends while queued fails the allocation and is released', async () => {
  const fake = fakeRunCloud({ activeAfter: 5 });
  const runtime = runtimeWith(fake);
  const pending = allocate(runtime, lease('lease-h'));
  fake.sessions.get('rc_ios_1')!.status = 'failed';
  await expect(pending).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    message: expect.stringMatching(/did not start \(failed\)/),
    details: { releaseStatus: 'confirmed' },
  });
  expect(fake.called('delete')[0]!.args).toEqual(['rc_ios_1']);
});

test("a lease the daemon lost track of is released by its tag; another provider's lease is not run.cloud's", async () => {
  const fake = fakeRunCloud();
  await allocate(runtimeWith(fake), lease('lease-i', 'android-instance'));
  const restarted = runtimeWith(fake);
  expect(await restarted.leaseLifecycle.release!(lease('lease-i', 'android-instance'))).toEqual({
    release: 'confirmed',
    provider: { runCloudSessionId: 'rc_android_1', runCloudSessionCount: 1 },
  });
  // Nothing left under the tag: the release is confirmed, with nothing to report.
  expect(await restarted.leaseLifecycle.release!(lease('lease-i', 'android-instance'))).toEqual({
    release: 'confirmed',
  });
  expect(
    await restarted.leaseLifecycle.release!(lease('lease-i', 'ios-instance', 'limrun')),
  ).toBeUndefined();
  expect(fake.sessions.get('rc_android_1')!.status).toBe('released');
  await restarted.recoverExpiredLease(lease('lease-i', 'android-instance'));
  await expect(
    restarted.recoverExpiredLease(lease('lease-i', 'ios-instance', 'limrun')),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
});

test('a daemon with no key starts; a lease refuses and names the variable', async () => {
  const runtime = createRunCloudRuntime({
    clientVersion: '0.0.0-test',
    runtimeInstance: 'test',
  }).runtime;
  await expect(allocate(runtime, lease('lease-j'))).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    message: expect.stringMatching(/RUN_CLOUD_API_KEY/),
  });
  await runtime.shutdown();
});

test('install packs a Simulator .app, sends a .zip as it is, refuses an .ipa, and sends an Android .apk', async () => {
  const fake = fakeRunCloud();
  const runtime = runtimeWith(fake);
  await allocate(runtime, lease('lease-k'));
  await allocate(runtime, lease('lease-l', 'android-instance'));
  const [ios] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'runcloud',
    leaseId: 'lease-k',
  }))!;
  const [android] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'runcloud',
    leaseId: 'lease-l',
  }))!;
  const dir = mkdtempForTestSync('runcloud-app-');
  fs.mkdirSync(path.join(dir, 'Demo.app'));
  fs.writeFileSync(path.join(dir, 'Demo.app', 'Info.plist'), '<plist/>');
  fs.writeFileSync(path.join(dir, 'Demo.zip'), 'zip');
  fs.writeFileSync(path.join(dir, 'Demo.ipa'), 'ipa');
  fs.writeFileSync(path.join(dir, 'demo.apk'), 'apk');

  expect(await runtime.installApp!(ios!, 'dev.example.demo', path.join(dir, 'Demo.app'))).toEqual({
    bundleId: 'dev.example.demo',
    launchTarget: 'dev.example.demo',
  });
  const packed = fake.called('install')[0]!.args[1] as { filename: string; size: number };
  expect(packed.filename).toBe('Demo.app.tar.gz');
  expect(packed.size).toBeGreaterThan(0);
  await runtime.installApp!(ios!, 'dev.example.demo', path.join(dir, 'Demo.zip'));
  expect(fake.called('install')[1]!.args[1]).toEqual({ filename: 'Demo.zip', size: 3 });
  await expect(runtime.installApp!(ios!, 'x', path.join(dir, 'Demo.ipa'))).rejects.toMatchObject({
    code: 'INVALID_ARGS',
    message: expect.stringMatching(/physical iPhone/),
  });
  await expect(
    runtime.installApp!(android!, 'x', path.join(dir, 'Demo.zip')),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  expect(
    await runtime.installApp!(android!, 'com.example.demo', path.join(dir, 'demo.apk')),
  ).toEqual({
    packageName: 'com.example.demo',
    launchTarget: 'com.example.demo',
  });
  expect(fake.called('install')[2]).toMatchObject({
    platform: 'android',
    args: ['rc_android_2', { filename: 'demo.apk' }],
  });
});

test('install answers the bundle id run.cloud read from the app over the hint', async () => {
  const fake = fakeRunCloud({ installMetadata: { bundleId: 'dev.example.real' } });
  const runtime = runtimeWith(fake);
  await allocate(runtime, lease('lease-m'));
  const [ios] = (await runtime.deviceInventoryProvider({
    leaseProvider: 'runcloud',
    leaseId: 'lease-m',
  }))!;
  const dir = mkdtempForTestSync('runcloud-app-');
  fs.writeFileSync(path.join(dir, 'Demo.tar.gz'), 'tgz');
  expect(await runtime.installApp!(ios!, 'hint', path.join(dir, 'Demo.tar.gz'))).toEqual({
    bundleId: 'dev.example.real',
    launchTarget: 'dev.example.real',
  });
});

test('a session run.cloud ended fails the heartbeat with the ended-instance reason and is forgotten', async () => {
  const fake = fakeRunCloud();
  const runtime = runtimeWith(fake);
  await allocate(runtime, lease('lease-n'));
  fake.sessions.get('rc_ios_1')!.status = 'released';
  await expect(runtime.leaseLifecycle.heartbeat!(lease('lease-n'))).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { reason: 'provider-instance-ended' },
  });
  expect(
    await runtime.deviceInventoryProvider({ leaseProvider: 'runcloud', leaseId: 'lease-n' }),
  ).toBeNull();
});

test('a release run.cloud could not finish is retried for the same session', async () => {
  const fake = fakeRunCloud({ failDelete: [true] });
  const runtime = runtimeWith(fake);
  await allocate(runtime, lease('lease-o'));
  expect(await runtime.leaseLifecycle.release!(lease('lease-o'))).toMatchObject({
    release: 'unknown',
    error: { code: 'COMMAND_FAILED', details: { runCloudCode: 'simulator_release_pending' } },
  });
  expect(await runtime.leaseLifecycle.release!(lease('lease-o'))).toEqual({
    release: 'confirmed',
    provider: { runCloudSessionId: 'rc_ios_1' },
  });
  expect(fake.called('delete').map((call) => call.args[0])).toEqual(['rc_ios_1', 'rc_ios_1']);
});

/** A stand-in for the daemon's rental journal: what `beforeCreate` and `rented` recorded, in order. */
function rentalJournal() {
  const events: string[] = [];
  return {
    events,
    rental: {
      beforeCreate: (key: string) => events.push(`beforeCreate ${key}`),
      rented: (id: string) => events.push(`rented ${id}`),
    },
  };
}

/** The lease the daemon's journal hands a restarted daemon: its id replaced by the rental's own. */
const journaled = (backend: DeviceLease['backend'] = 'ios-instance') =>
  lease(`rental-${'0'.repeat(64)}`, backend);

test('an allocation journals the lease tag before its create and the session id once run.cloud names it', async () => {
  const fake = fakeRunCloud();
  const journal = rentalJournal();
  const runtime = runtimeWith(fake);
  const created = fake.called('create');
  journal.rental.beforeCreate = (key) =>
    journal.events.push(`beforeCreate ${key} after ${created.length} creates`);
  await runtime.leaseLifecycle.allocate!(lease('lease-p'), { rental: journal.rental });
  expect(journal.events).toEqual(['beforeCreate lease-p after 0 creates', 'rented rc_ios_1']);
  // The same lease again reuses its session and journals nothing new.
  await runtime.leaseLifecycle.allocate!(lease('lease-p'), { rental: journal.rental });
  expect(journal.events).toHaveLength(2);
});

test('a journal that cannot record the tag stops the allocation before anything is created', async () => {
  const fake = fakeRunCloud();
  const runtime = runtimeWith(fake);
  await expect(
    runtime.leaseLifecycle.allocate!(lease('lease-q'), {
      rental: {
        beforeCreate: () => {
          throw new Error('Provider rental reservation is unavailable.');
        },
        rented: () => {},
      },
    }),
  ).rejects.toThrow(/reservation is unavailable/);
  expect(fake.called('create')).toHaveLength(0);
  expect(fake.called('list')).toHaveLength(0);
});

test('a restarted daemon recovers a rental by its session id, and a session run.cloud no longer has counts as released', async () => {
  const fake = fakeRunCloud();
  const journal = rentalJournal();
  await runtimeWith(fake).leaseLifecycle.allocate!(lease('lease-r', 'android-instance'), {
    rental: journal.rental,
  });
  const restarted = runtimeWith(fake);
  const recorded: string[] = [];
  const recover = (identity: { reconciliationKey?: string; instanceId?: string }) =>
    restarted.leaseLifecycle.recoverRental!(journaled('android-instance'), identity, (id) =>
      recorded.push(id),
    );
  expect(await recover({ reconciliationKey: 'lease-r', instanceId: 'rc_android_1' })).toBe(true);
  expect(fake.sessions.get('rc_android_1')!.status).toBe('released');
  expect(fake.called('list')).toHaveLength(0);
  expect(await recover({ instanceId: 'rc_android_1' })).toBe(true);
  expect(await recover({ instanceId: 'rc_android_gone' })).toBe(true);
  expect(recorded).toEqual([]);
});

test('a restarted daemon recovers a rental whose create never answered by the lease tag the create carried', async () => {
  const fake = fakeRunCloud();
  // A daemon journaled the tag and sent the create, then stopped before run.cloud answered with an id.
  await fake.api.ios.create({
    model: 'iphone',
    tags: { 'agent-device-lease': 'lease-s' },
    idempotencyKey: 'agent-device-lease-lease-s',
  } as never);
  expect(fake.sessions.get('rc_ios_1')!.status).toBe('active');
  const restarted = runtimeWith(fake);
  const recorded: string[] = [];
  expect(
    await restarted.leaseLifecycle.recoverRental!(
      journaled(),
      { reconciliationKey: 'lease-s' },
      (id) => recorded.push(id),
    ),
  ).toBe(true);
  expect(recorded).toEqual(['rc_ios_1']);
  expect(fake.sessions.get('rc_ios_1')!.status).toBe('released');
  expect(fake.called('list').at(-1)!.args[0]).toEqual({
    all: true,
    tags: { 'agent-device-lease': 'lease-s' },
  });
  // Nothing carries the tag any more, and the rental is older than a create can take: absence is confirmed.
  expect(
    await restarted.leaseLifecycle.recoverRental!(
      journaled(),
      { reconciliationKey: 'lease-s' },
      () => {},
    ),
  ).toBe(true);
});

test('recovery by tag does not confirm absence while a create sent when the rental started can still store its session', async () => {
  const fake = fakeRunCloud();
  const restarted = runtimeWith(fake, { createSettleMs: 60_000 });
  const now = Date.now();
  const recent = { ...journaled(), createdAt: now, heartbeatAt: now };
  const recorded: string[] = [];
  const recover = () =>
    restarted.leaseLifecycle.recoverRental!(recent, { reconciliationKey: 'lease-u' }, (id) =>
      recorded.push(id),
    );
  expect(await recover()).toBe(false);
  // The create lands after the first read; the daemon's next attempt finds and releases it.
  await fake.api.ios.create({
    model: 'iphone',
    tags: { 'agent-device-lease': 'lease-u' },
  } as never);
  expect(await recover()).toBe(true);
  expect(recorded).toEqual(['rc_ios_1']);
  expect(fake.sessions.get('rc_ios_1')!.status).toBe('released');
  // Past the window, an empty answer is final.
  expect(
    await restarted.leaseLifecycle.recoverRental!(
      { ...recent, createdAt: now - 60_000, heartbeatAt: now - 60_000 },
      { reconciliationKey: 'lease-u' },
      () => {},
    ),
  ).toBe(true);
});

test("a rental with no identity, another provider's, or one run.cloud cannot release is not confirmed", async () => {
  const fake = fakeRunCloud({ failDelete: [true] });
  await runtimeWith(fake).leaseLifecycle.allocate!(lease('lease-t'));
  const restarted = runtimeWith(fake);
  const recover = restarted.leaseLifecycle.recoverRental!;
  expect(await recover(journaled(), {}, () => {})).toBe(false);
  expect(
    await recover(
      lease(`rental-${'1'.repeat(64)}`, 'ios-instance', 'limrun'),
      { instanceId: 'rc_ios_1' },
      () => {},
    ),
  ).toBe(false);
  await expect(recover(journaled(), { instanceId: 'rc_ios_1' }, () => {})).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
  });
  expect(await recover(journaled(), { instanceId: 'rc_ios_1' }, () => {})).toBe(true);
  expect(fake.sessions.get('rc_ios_1')!.status).toBe('released');
});

test('the rental recovery principal names the account and API address without the key, and owns the platform runtime', () => {
  const principal = (extra: Record<string, unknown>) =>
    createRunCloudRuntime({ clientVersion: '0.0.0-test', ...extra });
  const a = principal({ apiKey: 'rc_secret_a' });
  expect(a.runtime.rentalRecoveryPrincipal).toMatch(/^principal-[0-9a-f]{64}$/);
  expect(a.runtime.rentalRecoveryPrincipal).not.toContain('rc_secret_a');
  expect(a.platformModule.owner).toEqual({
    kind: 'provider-runtime',
    provider: 'runcloud',
    instance: a.runtime.rentalRecoveryPrincipal,
  });
  expect(principal({ apiKey: 'rc_secret_a' }).runtime.rentalRecoveryPrincipal).toBe(
    a.runtime.rentalRecoveryPrincipal,
  );
  for (const baseUrl of [
    'https://api.run.cloud',
    'https://api.run.cloud/',
    'https://api.run.cloud//',
  ]) {
    expect(principal({ apiKey: 'rc_secret_a', baseUrl }).runtime.rentalRecoveryPrincipal).toBe(
      a.runtime.rentalRecoveryPrincipal,
    );
  }
  for (const other of [
    { apiKey: 'rc_secret_b' },
    { apiKey: 'rc_secret_a', baseUrl: 'https://dev.run.test' },
  ]) {
    expect(principal(other).runtime.rentalRecoveryPrincipal).not.toBe(
      a.runtime.rentalRecoveryPrincipal,
    );
  }
});
