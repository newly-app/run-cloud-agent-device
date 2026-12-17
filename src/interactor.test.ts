import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { mkdtempForTestSync } from './tmp-dir.fixtures.ts';
import type { DeviceLease } from '@agent-device/contracts/device';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import { readPngSize } from '@agent-device/capture-kit/png-size';
import {
  ANDROID_SCREEN,
  FakeRunCloudError,
  fakeRunCloud,
  iosTree,
  IOS_SCREEN,
  type FakeRunCloudOptions,
} from './fake-runcloud.fixtures.ts';
import { createRunCloudInteractor, gesturePlanSteps, type RunCloudSession } from './interactor.ts';

const lease = { leaseId: 'l', backend: 'ios-instance' } as DeviceLease;

function setup(platform: 'ios' | 'android', options: FakeRunCloudOptions = {}) {
  const fake = fakeRunCloud(options);
  const session: RunCloudSession = {
    lease,
    platform,
    sessionId: `rc_${platform}`,
    device: {
      id: `runcloud:${platform}:l`,
      name: 'x',
      platform: platform === 'ios' ? 'apple' : 'android',
      kind: 'simulator',
    },
  };
  const interactor = createRunCloudInteractor({ api: fake.api, session });
  return { fake, session, interactor };
}

test('iOS points and Android pixels become normalized points against the screen, read once and cached', async () => {
  const ios = setup('ios');
  await ios.interactor.tap(201, 437);
  await ios.interactor.tap(0, 874);
  expect(ios.fake.called('accessibilityTree')).toHaveLength(1);
  expect(ios.fake.called('tap').map((call) => call.args[1])).toEqual([
    { x: 0.5, y: 0.5 },
    { x: 0, y: 1 },
  ]);
  const android = setup('android');
  await android.interactor.tap(270, 2400 * 0.75);
  await android.interactor.tap(5000, -3);
  expect(android.fake.called('tap').map((call) => call.args[1])).toEqual([
    { x: 0.25, y: 0.75 },
    { x: 1, y: 0 },
  ]);
  // A snapshot refreshes the screen; a rotation forgets it.
  await android.interactor.snapshot();
  await android.interactor.setOrientation('landscape-left');
  await android.interactor.tap(1, 1);
  expect(android.fake.called('rotate')[0]!.args[1]).toBe('landscape_left');
  expect(android.fake.called('accessibilityTree')).toHaveLength(3);
});

test('a long press is one held gesture; waits past five seconds are split', async () => {
  const { fake, interactor } = setup('ios');
  await interactor.longPress(201, 437, 1200);
  await interactor.longPress(201, 437, 12_000);
  const [short, long] = fake.called('gesture').map((call) => call.args[1]);
  const point = { x: 0.5, y: 0.5 };
  expect(short).toEqual([
    { phase: 'begin', points: [point], delayMs: 1200 },
    { phase: 'end', points: [point] },
  ]);
  expect(long).toEqual([
    { phase: 'begin', points: [point], delayMs: 5000 },
    { phase: 'move', points: [point], delayMs: 5000 },
    { phase: 'move', points: [point], delayMs: 2000 },
    { phase: 'end', points: [point] },
  ]);
});

test('fill focuses the field, selects all, deletes, and types; an empty fill only clears', async () => {
  const ios = setup('ios');
  await ios.interactor.fill(201, 437, 'me@example.com');
  expect(
    ios.fake.calls
      .filter((call) => call.method !== 'accessibilityTree')
      .map((call) => [call.method, ...call.args.slice(1)]),
  ).toEqual([
    ['tap', { x: 0.5, y: 0.5 }],
    ['pressKey', 'a', ['meta']],
    ['pressKey', 'backspace', []],
    ['typeText', 'me@example.com'],
  ]);
  const android = setup('android');
  await android.interactor.fill(540, 1200, '');
  expect(
    android.fake.calls
      .filter((call) => call.method !== 'accessibilityTree')
      .map((call) => [call.method, ...call.args.slice(1)]),
  ).toEqual([
    ['tap', { x: 0.5, y: 0.5 }],
    ['pressKey', 'a', ['control']],
    ['pressKey', 'backspace', []],
  ]);
  await expect(android.interactor.type('héllo')).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await android.interactor.type('ab', 1);
  expect(android.fake.called('typeText').map((call) => call.args[1])).toEqual(['a', 'b']);
});

test("scroll swipes along agent-device's planned path, in normalized points", async () => {
  const { fake, interactor } = setup('android');
  const result = await interactor.scroll('down', { amount: 0.5 });
  const [, from, to, durationMs] = fake.called('swipe')[0]!.args as [
    string,
    { x: number; y: number },
    { x: number; y: number },
    number,
  ];
  expect(from.x).toBeCloseTo(0.5);
  expect(to.x).toBeCloseTo(0.5);
  // Scrolling down reveals what is below, so the finger moves up the screen by half of it.
  expect(from.y - to.y).toBeCloseTo(0.5, 2);
  expect(durationMs).toBe(300);
  expect(result).toMatchObject({
    direction: 'down',
    backend: 'runcloud',
    referenceHeight: ANDROID_SCREEN.height,
  });
});

test('open launches by bundle id, opens URLs and deep links, and close terminates', async () => {
  const { fake, interactor } = setup('ios');
  expect(
    await interactor.open('dev.example.demo', {
      launchArgs: ['-flag', 'on'],
      terminateRunningApp: true,
    }),
  ).toEqual({
    launchedAppBundleId: 'dev.example.demo',
  });
  await interactor.open('https://example.com/path');
  await interactor.open('dev.example.demo', { url: 'demo://item/1' });
  await interactor.close('dev.example.demo');
  await interactor.close('');
  expect(fake.calls.map((call) => [call.method, ...call.args.slice(1)])).toEqual([
    ['launchApp', 'dev.example.demo', { arguments: ['-flag', 'on'], terminateRunning: true }],
    ['openUrl', 'https://example.com/path'],
    ['launchApp', 'dev.example.demo', {}],
    ['openUrl', 'demo://item/1'],
    ['terminateApp', 'dev.example.demo'],
  ]);
});

test('launch arguments are iOS only; an SDK or API without app launch is refused with a clear hint', async () => {
  const android = setup('android');
  await expect(
    android.interactor.open('com.example.demo', { launchArgs: ['x'] }),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: expect.stringMatching(/iOS apps only/),
  });
  await expect(
    setup('ios', { withoutAppLifecycle: true }).interactor.open('dev.example.demo'),
  ).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: expect.stringMatching(/0\.68\.0/),
  });
  const notDeployed = setup('ios', {
    launchError: new FakeRunCloudError(404, 'Route POST:/run-cloud/ios/x/apps/launch not found'),
  });
  await expect(notDeployed.interactor.open('dev.example.demo')).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
    message: expect.stringMatching(/does not serve app launch yet/),
  });
  const notInstalled = setup('ios', {
    launchError: new FakeRunCloudError(404, 'app is not installed', 'app_not_installed'),
  });
  await expect(notInstalled.interactor.open('dev.example.demo')).rejects.toMatchObject({
    code: 'COMMAND_FAILED',
    details: { runCloudCode: 'app_not_installed' },
  });
});

test('back is Android only; home, the app switcher and the clipboard map to run.cloud', async () => {
  const ios = setup('ios');
  await expect(ios.interactor.back()).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  await ios.interactor.home!();
  await ios.interactor.appSwitcher!();
  await expect(ios.interactor.setOrientation('portrait-upside-down')).rejects.toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  await ios.interactor.writeClipboard!('copied');
  expect(await ios.interactor.readClipboard!()).toBe('copied');
  const android = setup('android');
  await android.interactor.back();
  await android.interactor.appSwitcher!();
  expect(ios.fake.called('pressButton').map((call) => call.args[1])).toEqual([
    'home',
    'appSwitcher',
  ]);
  expect(android.fake.called('pressButton').map((call) => call.args[1])).toEqual([
    'back',
    'recents',
  ]);
});

test('an iOS screenshot is written at one pixel per point unless asked otherwise; Android keeps its pixels', async () => {
  const dir = mkdtempForTestSync('runcloud-shot-');
  const ios = setup('ios');
  await ios.interactor.screenshot(path.join(dir, 'ios.png'));
  expect(await readPngSize(path.join(dir, 'ios.png'))).toEqual(IOS_SCREEN);
  await ios.interactor.screenshot(path.join(dir, 'ios2.png'), { pixelDensity: 2 });
  expect(await readPngSize(path.join(dir, 'ios2.png'))).toEqual({ width: 804, height: 1748 });
  const android = setup('android');
  await android.interactor.screenshot(path.join(dir, 'nested', 'android.png'));
  expect(await readPngSize(path.join(dir, 'nested', 'android.png'))).toEqual(ANDROID_SCREEN);
  expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
});

test('gesture plans become begin, move and end steps at every sample time, two fingers at most', () => {
  const screen = { width: 400, height: 800 };
  const pinch = {
    topology: 'multi',
    intent: 'pinch',
    durationMs: 300,
    viewport: { x: 0, y: 0, ...screen },
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 400 } },
          { offsetMs: 300, point: { x: 0, y: 400 } },
        ],
      },
      {
        pointerId: 1,
        samples: [
          { offsetMs: 0, point: { x: 300, y: 400 } },
          { offsetMs: 150, point: { x: 350, y: 400 } },
          { offsetMs: 300, point: { x: 400, y: 400 } },
        ],
      },
    ],
  } as unknown as GesturePlan;
  expect(gesturePlanSteps(pinch, screen)).toEqual([
    {
      phase: 'begin',
      points: [
        { x: 0.25, y: 0.5 },
        { x: 0.75, y: 0.5 },
      ],
      delayMs: 150,
    },
    {
      phase: 'move',
      points: [
        { x: 0.125, y: 0.5 },
        { x: 0.875, y: 0.5 },
      ],
      delayMs: 150,
    },
    {
      phase: 'end',
      points: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 },
      ],
    },
  ]);
  const pointers = pinch.pointers as readonly unknown[];
  const threeFingers = {
    ...pinch,
    intent: 'tap',
    pointers: [...pointers, pointers[0]],
  } as unknown as GesturePlan;
  expect(() => gesturePlanSteps(threeFingers, screen)).toThrow(/two fingers/);
});

test('a gesture waits as long as it lasts; one longer than run.cloud runs is refused before it starts', async () => {
  const { fake, interactor } = setup('ios');
  await interactor.longPress(201, 437, 20_000);
  expect(fake.called('gesture')).toHaveLength(1);
  await expect(interactor.longPress(201, 437, 51_000)).rejects.toMatchObject({
    code: 'INVALID_ARGS',
  });
  expect(fake.called('gesture')).toHaveLength(1);
});

test('text longer than one typeText goes in pieces, in order', async () => {
  const { fake, interactor } = setup('android');
  const text = 'a'.repeat(10_000) + 'b'.repeat(5);
  await interactor.type(text);
  expect(fake.called('typeText').map((call) => (call.args[1] as string).length)).toEqual([
    10_000, 5,
  ]);
});

function observeEmail(...values: string[]) {
  const { fake, session, interactor } = setup('ios');
  session.screen = IOS_SCREEN;
  const read = vi.spyOn(fake.api.ios, 'accessibilityTree').mockImplementation(async () => {
    const tree = iosTree();
    const field = tree.roots[0]!.children.find((node) => node.identifier === 'email')!;
    field.value = values.length > 1 ? values.shift()! : values[0]!;
    return tree;
  });
  return { fake, read, interactor };
}

test('iOS fill waits for a trailing character without replaying the input', async () => {
  const { fake, read, interactor } = observeEmail('ivy@example.co', 'ivy@example.com');
  await interactor.fill(201, 322, 'ivy@example.com');
  expect(read).toHaveBeenCalledTimes(2);
  expect(fake.called('typeText').map((call) => call.args[1])).toEqual(['ivy@example.com']);
});

test.each(['Iy', 'Iv'])(
  'iOS fill reports stable missing characters without exposing text (%s)',
  async (partial) => {
    const { fake, read, interactor } = observeEmail(partial);
    const error = await interactor.fill(201, 322, 'Ivy').catch((error: unknown) => error);
    expect(error).toMatchObject({ code: 'COMMAND_FAILED', details: { dispatched: 'unknown' } });
    expect(String(error) + JSON.stringify(error)).not.toMatch(/Ivy|Iy|Iv/);
    expect(read).toHaveBeenCalledTimes(3);
    expect(fake.called('typeText')).toHaveLength(1);
  },
);

test('iOS fill leaves formatted and secure fields alone and tolerates unavailable AX', async () => {
  const { read, interactor } = observeEmail('1-2');
  await interactor.fill(201, 322, '1234');
  await interactor.fill(201, 382, 'secret');
  read.mockRejectedValueOnce(new Error('unavailable'));
  await interactor.fill(201, 322, 'Ivy');
  expect(read).toHaveBeenCalledTimes(3);
});

test('iOS fill stops checking if the field changes and does not read after a clear', async () => {
  const { read, interactor } = observeEmail('Iv');
  const first = iosTree();
  const field = first.roots[0]!.children.find((node) => node.identifier === 'email')!;
  field.identifier = 'other';
  field.value = 'Iv';
  read.mockResolvedValueOnce(first);
  await interactor.fill(201, 322, 'Ivy');
  expect(read).toHaveBeenCalledTimes(2);
  await interactor.fill(201, 322, '');
  expect(read).toHaveBeenCalledTimes(2);
});
