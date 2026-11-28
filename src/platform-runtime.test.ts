import { expect, test } from 'vitest';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { PlatformRuntimeHost } from '@agent-device/contracts/platform-runtime-operations';
import { fakeRunCloud } from './fake-runcloud.fixtures.ts';
import { createRunCloudRuntime } from './runtime.ts';

const lease = (leaseId: string, backend: DeviceLease['backend']): DeviceLease => ({
  leaseId,
  tenantId: 't',
  runId: 'r',
  backend,
  leaseProvider: 'runcloud',
  createdAt: 0,
  heartbeatAt: 0,
  expiresAt: 0,
});
const host = {
  snapshot: { presentIosAcquisition: async () => ({}) },
  appleDeployment: { prepareArtifact: async () => ({}) },
  androidDeployment: { prepareArtifact: async () => ({}) },
} as unknown as PlatformRuntimeHost;

type Facts = Record<string, { available: boolean; reason?: string; hint?: string }>;

async function setup() {
  const fake = fakeRunCloud();
  const { runtime, platformModule } = createRunCloudRuntime({
    api: fake.api,
    clientVersion: '0.0.0-test',
    runtimeInstance: 'test',
  });
  const owner = await platformModule.loadRuntime(host);
  await runtime.leaseLifecycle.allocate!(lease('lease-ios', 'ios-instance'));
  await runtime.leaseLifecycle.allocate!(lease('lease-android', 'android-instance'));
  const device = async (leaseId: string) =>
    (await runtime.deviceInventoryProvider({ leaseProvider: 'runcloud', leaseId }))![0]!;
  return { runtime, owner, ios: await device('lease-ios'), android: await device('lease-android') };
}

const SERVED = [
  'captureSnapshot',
  'captureScreenshot',
  'tapPoint',
  'longPressPoint',
  'fillPoint',
  'focusPoint',
  'typeText',
  'scrollDirection',
  'performGesturePlan',
  'performMultiTouchGesturePlan',
  'home',
  'appSwitcher',
  'setOrientation',
  'readClipboard',
  'writeClipboard',
  'triggerAppEvent',
  'openApplication',
  'closeApplication',
  'deployApp',
  'ensureReady',
];

test("a live session's facts: what run.cloud serves is available on both platforms, and every gap says why", async () => {
  const { owner, ios, android } = await setup();
  const iosFacts = (await owner.inspectFacts(ios)).operations as Facts;
  const androidFacts = (await owner.inspectFacts(android)).operations as Facts;
  for (const operation of SERVED) {
    expect(iosFacts[operation], operation).toMatchObject({ available: true });
    expect(androidFacts[operation], operation).toMatchObject({ available: true });
  }
  expect(androidFacts.back).toMatchObject({ available: true });
  expect(iosFacts.back).toMatchObject({
    available: false,
    hint: expect.stringMatching(/no system back button/),
  });
  for (const operation of [
    'appLogStart',
    'screenRecordingStart',
    'listApps',
    'uninstallApp',
    'keyboardDismiss',
    'readAlert',
  ]) {
    expect(iosFacts[operation], operation).toMatchObject({
      available: false,
      reason: 'unsupported-provider-mode',
      hint: expect.stringMatching(/run\.cloud|agent-device/),
    });
  }
  for (const fact of Object.values(iosFacts)) {
    if (!fact.available) expect(fact.hint ?? fact.reason).toBeTruthy();
  }
});

test('a device without a live session reports nothing available and cannot be bound', async () => {
  const { runtime, owner, ios } = await setup();
  await runtime.leaseLifecycle.release!(lease('lease-ios', 'ios-instance'));
  const facts = (await owner.inspectFacts(ios)).operations as Facts;
  expect(facts.tapPoint).toMatchObject({ available: false, reason: 'owner-capability-missing' });
  await expect(
    owner.bind({
      device: ios,
      intent: { kind: 'any' },
      scope: { signal: new AbortController().signal },
    } as never),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
});

test('a binding exposes the served operations and routes taps through run.cloud', async () => {
  const { owner, android } = await setup();
  const binding = await owner.bind({
    device: android,
    intent: { kind: 'any' },
    scope: { signal: new AbortController().signal },
  } as never);
  const operations = binding.operations as Record<string, unknown>;
  for (const operation of [
    'tapPoint',
    'fillPoint',
    'captureSnapshot',
    'captureScreenshot',
    'scrollDirection',
    'performGesturePlan',
    'back',
    'home',
    'openApplication',
    'deployApp',
  ]) {
    expect(typeof operations[operation], operation).toBe('function');
  }
  expect(operations.appLogStart).toBeUndefined();
});
