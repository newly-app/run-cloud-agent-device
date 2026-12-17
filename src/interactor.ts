import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  SimulatorAccessibilityNode,
  SimulatorGestureStep,
  SimulatorPoint,
} from '@run-cloud/sdk';
import { isDeepLinkTarget } from '@agent-device/contracts/command';
import type { DeviceLease, DeviceRotation } from '@agent-device/contracts/device';
import type { GesturePlan, PointerTrajectory } from '@agent-device/contracts/gesture-plan-types';
import type {
  ApplicationLaunchReport,
  Interactor,
  ScreenshotOptions,
  SnapshotOptions,
  SnapshotRuntimeResult,
} from '@agent-device/contracts/interactor-types';
import { PLATFORM_RUNTIME_REASONS } from '@agent-device/contracts/platform-runtime';
import type { ScrollExecutionOptions } from '@agent-device/contracts/scroll-command';
import {
  DEFAULT_IOS_SCROLL_DURATION_MS,
  DEFAULT_MOBILE_SCROLL_DURATION_MS,
} from '@agent-device/contracts/scroll-command';
import {
  buildScrollGesturePlan,
  type ScrollDirection,
} from '@agent-device/contracts/scroll-gesture';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, discloseDispatchAfterSteps } from '@agent-device/kernel/errors';
import { runCloudCall, type RunCloudApi, type RunCloudSimulators } from './client.ts';
import type { RunCloudPlatform } from './device.ts';
import { runCloudSnapshotFromTree, snapshotScreen } from './snapshot.ts';

/** One lease's live run.cloud session. `screen` caches the size taps are normalized against. */
export type RunCloudSession = {
  readonly lease: DeviceLease;
  readonly platform: RunCloudPlatform;
  readonly sessionId: string;
  readonly device: DeviceInfo;
  screen?: { width: number; height: number };
};

/** Hold applied when the caller names no duration; matches the other interactors. */
const DEFAULT_LONG_PRESS_MS = 800;
/** run.cloud's limits for one gesture step's wait, a swipe's duration and a gesture's step count. */
const GESTURE_STEP_DELAY_MAX_MS = 5_000;
const GESTURE_STEPS_MAX = 1_000;
const SWIPE_DURATION = { min: 50, max: 30_000 };
/** run.cloud's longest interaction timeout, the margin a gesture's acknowledgement needs, and so its longest gesture. */
const INTERACTION_TIMEOUT_MAX_MS = 60_000;
const GESTURE_TIMEOUT_MARGIN_MS = 10_000;
const GESTURE_WAITS_MAX_MS = INTERACTION_TIMEOUT_MAX_MS - GESTURE_TIMEOUT_MARGIN_MS;
/** The most characters one run.cloud typeText takes; longer text goes in several. */
const TYPE_TEXT_CHUNK = 10_000;

const ORIENTATIONS = {
  portrait: 'portrait',
  'portrait-upside-down': 'portrait_upside_down',
  'landscape-left': 'landscape_left',
  'landscape-right': 'landscape_right',
} as const satisfies Record<DeviceRotation, string>;

export function createRunCloudInteractor(params: {
  api: RunCloudApi;
  session: RunCloudSession;
  signal?: AbortSignal;
}): Interactor {
  return new RunCloudInteractor(params.api, params.session, params.signal);
}

/**
 * One run.cloud session's device actions, all through `@run-cloud/sdk`. run.cloud takes points
 * normalized to the screen (0..1), so every point agent-device names, in iOS points or Android
 * pixels, is divided by the screen size the session's accessibility tree reports in the same units.
 * Members run.cloud has no action for are absent, and the owner's facts refuse them before they bind.
 */
class RunCloudInteractor implements Interactor {
  private readonly api: RunCloudApi;
  private readonly session: RunCloudSession;
  private readonly signal: AbortSignal | undefined;

  constructor(api: RunCloudApi, session: RunCloudSession, signal?: AbortSignal) {
    this.api = api;
    this.session = session;
    this.signal = signal;
  }

  private get simulators(): RunCloudSimulators {
    return this.api[this.session.platform];
  }

  private get id(): string {
    return this.session.sessionId;
  }

  private get options() {
    return this.signal ? { signal: this.signal } : {};
  }

  async open(
    app: string,
    options?: { url?: string; launchArgs?: string[]; terminateRunningApp?: boolean },
  ): Promise<ApplicationLaunchReport | void> {
    const target = app.trim();
    if (options?.url) {
      if (target) await this.launch(target, options.launchArgs, options.terminateRunningApp);
      await this.openUrl(options.url);
      return target ? { launchedAppBundleId: target } : undefined;
    }
    if (isDeepLinkTarget(target)) {
      await this.openUrl(target);
      return;
    }
    await this.launch(target, options?.launchArgs, options?.terminateRunningApp);
    return { launchedAppBundleId: target };
  }

  private async openUrl(url: string): Promise<void> {
    await runCloudCall('open url', async () => await this.simulators.openUrl(this.id, url));
  }

  /** run.cloud launches an installed app by bundle id (iOS) or package name (Android). */
  private async launch(
    app: string,
    launchArgs?: string[],
    terminateRunning?: boolean,
  ): Promise<void> {
    if (!app) {
      throw new AppError(
        'INVALID_ARGS',
        'run.cloud opens an app by its bundle id or package name.',
      );
    }
    if (launchArgs?.length && this.session.platform === 'android') {
      throw unsupported('open', 'run.cloud passes launch arguments to iOS apps only.', {
        hint: 'Open the app without --launch-args, or open a deep link.',
      });
    }
    const simulators = this.simulators;
    const launchApp = simulators.launchApp;
    if (typeof launchApp !== 'function') throw sdkWithoutAppLifecycle('open');
    await runCloudCall(
      'app launch',
      async () =>
        await launchApp.call(simulators, this.id, app, {
          ...(launchArgs?.length ? { arguments: launchArgs } : {}),
          ...(terminateRunning !== undefined ? { terminateRunning } : {}),
          ...this.options,
        }),
    );
  }

  /** run.cloud starts no local app or viewer, so there is nothing to raise. */
  async openDevice(): Promise<void> {}

  /** Terminates the app by bundle id or package name; an unnamed close has nothing to name. */
  async close(app: string): Promise<void> {
    const target = app.trim();
    if (!target) return;
    const simulators = this.simulators;
    const terminateApp = simulators.terminateApp;
    if (typeof terminateApp !== 'function') throw sdkWithoutAppLifecycle('close');
    await runCloudCall(
      'app terminate',
      async () => await terminateApp.call(simulators, this.id, target, this.options),
    );
  }

  async tap(x: number, y: number): Promise<void> {
    const point = await this.point(x, y);
    await runCloudCall('tap', async () => await this.simulators.tap(this.id, point, this.options));
  }

  /** A held touch: one gesture that begins at the point, waits, and ends there. */
  async longPress(x: number, y: number, durationMs = DEFAULT_LONG_PRESS_MS): Promise<void> {
    const point = await this.point(x, y);
    await this.gesture(holdSteps([point], Math.max(0, durationMs)), 'longpress');
  }

  async focus(x: number, y: number): Promise<void> {
    await this.tap(x, y);
  }

  /** Types into whatever holds focus, as a US keyboard would. A delay types one character at a time. */
  async type(text: string, delayMs?: number): Promise<void> {
    requireTypeableText(text);
    if (!text) return;
    if (!delayMs || delayMs <= 0) {
      await this.typeText(text);
      return;
    }
    const chars = Array.from(text);
    let dispatched = 0;
    try {
      for (const char of chars) {
        await this.typeText(char);
        dispatched += 1;
        if (dispatched < chars.length) {
          await sleep(delayMs, undefined, this.signal ? { signal: this.signal } : {});
        }
      }
    } catch (error) {
      throw discloseDispatchAfterSteps(error, dispatched);
    }
  }

  /** Text longer than one typeText takes goes in several, in order. */
  private async typeText(text: string): Promise<void> {
    for (let start = 0; start < text.length; start += TYPE_TEXT_CHUNK) {
      await this.typeTextChunk(text.slice(start, start + TYPE_TEXT_CHUNK));
    }
  }

  private async typeTextChunk(text: string): Promise<void> {
    await runCloudCall(
      'type',
      async () => await this.simulators.typeText(this.id, text, this.options),
    );
  }

  /**
   * Replaces the field's text: a tap focuses it, select-all (Command-A on iOS, Control-A on Android)
   * and Delete empty it, and the text is typed. The empty string is a clear request and stops after
   * the delete, so a fill never reports success over an untouched value it was asked to replace.
   */
  async fill(x: number, y: number, text: string, delayMs?: number): Promise<void> {
    requireTypeableText(text);
    await this.tap(x, y);
    const modifier = this.session.platform === 'ios' ? 'meta' : 'control';
    await runCloudCall(
      'fill',
      async () =>
        await this.simulators.pressKey(this.id, 'a', { modifiers: [modifier], ...this.options }),
    );
    await runCloudCall(
      'fill',
      async () => await this.simulators.pressKey(this.id, 'backspace', this.options),
    );
    if (!text) return;
    await this.type(text, delayMs);
    if (this.session.platform === 'ios' && text.length > 1 && !/[\t\n]/.test(text)) {
      await this.checkIosFill(x, y, text);
    }
  }

  // A completed typeText can still leave a partial value. Read again before reporting it:
  // the last keystrokes may still be arriving. Never replay a write after focus may have moved.
  private async checkIosFill(x: number, y: number, text: string): Promise<void> {
    let previous: SimulatorAccessibilityNode | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(250, undefined, this.options);
      const tree = await this.simulators
        .accessibilityTree(this.id, {
          ...this.options,
          timeoutMs: 2000,
        })
        .catch(() => {
          this.signal?.throwIfAborted();
          // Accessibility is optional for coordinate fills.
          return undefined;
        });
      if (!tree || tree.truncated) return;
      const field = fieldAt(tree.roots, x, y);
      if (!field?.value || !isPartialValue(field.value, text)) return;
      if (previous && (previous.path !== field.path || previous.identifier !== field.identifier))
        return;
      if (attempt === 2 && previous?.value === field.value) {
        throw new AppError(
          'COMMAND_FAILED',
          'The iOS field still contains only part of the requested text.',
          {
            dispatched: 'unknown',
            hint: 'Check the field and any app input limits before filling it again.',
          },
        );
      }
      previous = field;
    }
  }

  /**
   * One directional scroll as one swipe along the path agent-device's own planner draws, so the
   * distance, edge insets and container clamp mean what they mean on a local device.
   */
  async scroll(
    direction: ScrollDirection,
    options?: ScrollExecutionOptions,
  ): Promise<Record<string, unknown>> {
    const screen = await this.screen();
    const plan = buildScrollGesturePlan({
      direction,
      ...(options?.amount === undefined ? {} : { amount: options.amount }),
      ...(options?.pixels === undefined ? {} : { pixels: options.pixels }),
      referenceWidth: screen.width,
      referenceHeight: screen.height,
      ...(options?.containerRect === undefined
        ? {}
        : { container: relativeToScreen(options.containerRect, screen) }),
    });
    const durationMs = Math.round(
      clamp(
        options?.durationMs ??
          (this.session.platform === 'ios'
            ? DEFAULT_IOS_SCROLL_DURATION_MS
            : DEFAULT_MOBILE_SCROLL_DURATION_MS),
        SWIPE_DURATION.min,
        SWIPE_DURATION.max,
      ),
    );
    await runCloudCall(
      'scroll',
      async () =>
        await this.simulators.swipe(
          this.id,
          normalize(plan.x1, plan.y1, screen),
          normalize(plan.x2, plan.y2, screen),
          { durationMs, ...this.options },
        ),
    );
    return { ...plan, durationMs, backend: 'runcloud' };
  }

  /** A gesture plan (swipe, pan, fling, drag, pinch, rotate, two-finger tap) as run.cloud gesture steps. */
  async performGesture(plan: GesturePlan): Promise<Record<string, unknown>> {
    const screen = await this.screen();
    const steps = gesturePlanSteps(plan, screen);
    await this.gesture(steps, 'gesture');
    return { stepCount: steps.length, pointerCount: plan.pointers.length, backend: 'runcloud' };
  }

  /**
   * run.cloud acknowledges a gesture after it ends, within the request's timeout (at most a minute),
   * so the timeout covers the gesture's own waits plus a margin, and a longer gesture is refused
   * before it starts rather than cut off partway.
   */
  private async gesture(steps: SimulatorGestureStep[], action: string): Promise<void> {
    const waits = steps.reduce((total, step) => total + (step.delayMs ?? 0), 0);
    if (waits > GESTURE_WAITS_MAX_MS) {
      throw new AppError(
        'INVALID_ARGS',
        `run.cloud runs a gesture of at most ${GESTURE_WAITS_MAX_MS / 1000} seconds; this one lasts ${Math.ceil(waits / 1000)}.`,
        { command: action },
      );
    }
    const timeoutMs = Math.min(
      INTERACTION_TIMEOUT_MAX_MS,
      Math.max(15_000, waits + GESTURE_TIMEOUT_MARGIN_MS),
    );
    await runCloudCall(
      action,
      async () => await this.simulators.gesture(this.id, steps, { timeoutMs, ...this.options }),
    );
  }

  /**
   * run.cloud answers a PNG. iOS Simulators capture at their native scale, while agent-device reports
   * an iOS Simulator screenshot at the requested pixel density (1x, one pixel per point, by default),
   * so the image is rescaled from the density the session's point size implies.
   */
  async screenshot(outPath: string, options?: ScreenshotOptions): Promise<void> {
    const png = await runCloudCall(
      'screenshot',
      async () => await this.simulators.screenshot(this.id, this.options),
    );
    const directory = path.dirname(outPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = path.join(
      directory,
      `.${path.basename(outPath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await fs.promises.writeFile(temporaryPath, png);
      if (this.session.platform === 'ios') {
        await normalizeIosDensity(temporaryPath, await this.screen(), options?.pixelDensity);
      }
      await fs.promises.rename(temporaryPath, outPath);
    } catch (error) {
      await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async snapshot(options?: SnapshotOptions): Promise<SnapshotRuntimeResult> {
    const signal = options?.signal ?? this.signal;
    const tree = await runCloudCall(
      'snapshot',
      async () => await this.simulators.accessibilityTree(this.id, signal ? { signal } : {}),
    );
    // A tree read mid-launch can report no screen size; the last one measured stands in for it.
    this.session.screen = snapshotScreen(tree) ?? this.session.screen;
    return await runCloudSnapshotFromTree(tree, this.id, this.session.screen);
  }

  /** Android's system back button. iOS has none, and its facts refuse back before it binds. */
  async back(): Promise<void> {
    if (this.session.platform !== 'android') {
      throw unsupported('back', "iOS has no system back button; click the app's own back control.");
    }
    await this.pressButton('back');
  }

  async home(): Promise<void> {
    await this.pressButton('home');
  }

  async appSwitcher(): Promise<void> {
    await this.pressButton(this.session.platform === 'ios' ? 'appSwitcher' : 'recents');
  }

  private async pressButton(button: 'home' | 'back' | 'appSwitcher' | 'recents'): Promise<void> {
    await runCloudCall(
      button,
      async () => await this.simulators.pressButton(this.id, button, this.options),
    );
  }

  /** iPhone Simulators rotate to portrait and either landscape; Android emulators to all four. */
  async setOrientation(orientation: DeviceRotation): Promise<{ orientation: DeviceRotation }> {
    if (orientation === 'portrait-upside-down' && this.session.platform === 'ios') {
      throw unsupported(
        'orientation',
        'run.cloud iOS Simulators rotate to portrait, landscape-left and landscape-right.',
      );
    }
    await runCloudCall(
      'orientation',
      async () => await this.simulators.rotate(this.id, ORIENTATIONS[orientation], this.options),
    );
    // The screen turns with the device, so the next point is measured against a fresh read.
    this.session.screen = undefined;
    return { orientation };
  }

  async readClipboard(): Promise<string> {
    const result = await runCloudCall(
      'clipboard read',
      async () => await this.simulators.getClipboard(this.id, this.options),
    );
    return result.result.text;
  }

  async writeClipboard(text: string): Promise<void> {
    await runCloudCall(
      'clipboard write',
      async () => await this.simulators.setClipboard(this.id, text, this.options),
    );
  }

  async setSetting(): Promise<void> {
    throw unsupported(
      'settings',
      "agent-device's settings are not mapped to run.cloud yet; @run-cloud/sdk sets appearance, location and permissions directly.",
    );
  }

  /** A point in the platform's units as run.cloud's normalized 0..1 point. */
  private async point(x: number, y: number): Promise<SimulatorPoint> {
    return normalize(x, y, await this.screen());
  }

  /** The screen size, from the last snapshot or, when none was taken, from a fresh tree read. */
  private async screen(): Promise<{ width: number; height: number }> {
    if (this.session.screen) return this.session.screen;
    const tree = await runCloudCall(
      'screen size',
      async () => await this.simulators.accessibilityTree(this.id, this.options),
    );
    const screen = snapshotScreen(tree);
    if (!screen) {
      throw new AppError(
        'COMMAND_FAILED',
        'run.cloud reported no screen size for this session yet.',
        {
          runCloudSessionId: this.id,
          hint: 'Retry once the app has finished launching.',
        },
      );
    }
    this.session.screen = screen;
    return screen;
  }
}

export function normalize(
  x: number,
  y: number,
  screen: { width: number; height: number },
): SimulatorPoint {
  return {
    x: round(clamp(x / screen.width, 0, 1)),
    y: round(clamp(y / screen.height, 0, 1)),
  };
}

/** A touch that begins at its points, holds, and lifts, as run.cloud gesture steps. */
function holdSteps(points: SimulatorPoint[], durationMs: number): SimulatorGestureStep[] {
  const tuple = points as SimulatorGestureStep['points'];
  const first = Math.min(durationMs, GESTURE_STEP_DELAY_MAX_MS);
  return [
    { phase: 'begin', points: tuple, delayMs: first },
    ...splitWait(tuple, durationMs - first),
    { phase: 'end', points: tuple },
  ];
}

/** A wait longer than one step allows, as stationary move steps that each wait at most the limit. */
function splitWait(
  points: SimulatorGestureStep['points'],
  durationMs: number,
): SimulatorGestureStep[] {
  const steps: SimulatorGestureStep[] = [];
  for (let left = durationMs; left > 0; left -= GESTURE_STEP_DELAY_MAX_MS) {
    steps.push({ phase: 'move', points, delayMs: Math.min(left, GESTURE_STEP_DELAY_MAX_MS) });
  }
  return steps;
}

/**
 * A plan's pointer trajectories as one run.cloud gesture: one step at every sample time of any
 * pointer (each pointer's point there interpolated), `begin` first, `end` last, and the time to the
 * next sample as each step's wait. run.cloud touches with at most two fingers.
 */
export function gesturePlanSteps(
  plan: GesturePlan,
  screen: { width: number; height: number },
): SimulatorGestureStep[] {
  const pointers = plan.pointers as readonly PointerTrajectory<number>[];
  if (pointers.length > 2) {
    throw unsupported('gesture', 'run.cloud gestures touch with at most two fingers.');
  }
  let offsets = [...new Set(pointers.flatMap((p) => p.samples.map((s) => s.offsetMs)))].sort(
    (a, b) => a - b,
  );
  if (offsets.length > GESTURE_STEPS_MAX) offsets = thin(offsets, GESTURE_STEPS_MAX);
  const pointsAt = (offset: number) =>
    pointers.map((pointer) => {
      const point = pointAt(pointer, offset);
      return normalize(point.x, point.y, screen);
    }) as SimulatorGestureStep['points'];
  if (offsets.length < 2) {
    return holdSteps([...pointsAt(offsets[0] ?? 0)], plan.durationMs);
  }
  const steps: SimulatorGestureStep[] = [];
  offsets.forEach((offset, index) => {
    const last = index === offsets.length - 1;
    const points = pointsAt(offset);
    const wait = last ? 0 : Math.round(offsets[index + 1]! - offset);
    steps.push({
      phase: index === 0 ? 'begin' : last ? 'end' : 'move',
      points,
      ...(last ? {} : { delayMs: Math.min(wait, GESTURE_STEP_DELAY_MAX_MS) }),
    });
    if (!last && wait > GESTURE_STEP_DELAY_MAX_MS) {
      steps.push(...splitWait(points, wait - GESTURE_STEP_DELAY_MAX_MS));
    }
  });
  return steps;
}

function pointAt(pointer: PointerTrajectory<number>, offset: number): { x: number; y: number } {
  const samples = pointer.samples;
  const first = samples[0]!;
  if (offset <= first.offsetMs) return first.point;
  for (let index = 1; index < samples.length; index += 1) {
    const next = samples[index]!;
    if (offset > next.offsetMs) continue;
    const previous = samples[index - 1]!;
    const span = next.offsetMs - previous.offsetMs;
    const t = span <= 0 ? 1 : (offset - previous.offsetMs) / span;
    return {
      x: previous.point.x + (next.point.x - previous.point.x) * t,
      y: previous.point.y + (next.point.y - previous.point.y) * t,
    };
  }
  return samples.at(-1)!.point;
}

/** At most `limit` of the offsets, evenly spaced, keeping the first and the last. */
function thin(offsets: number[], limit: number): number[] {
  const step = (offsets.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => offsets[Math.round(index * step)]!);
}

/** run.cloud types printable ASCII, tabs and line feeds, as a US keyboard does. */
function requireTypeableText(text: string): void {
  if (/[^\t\n -~]/.test(text)) {
    throw new AppError(
      'INVALID_ARGS',
      'run.cloud types printable ASCII, tabs and line feeds only, as a US keyboard does.',
      {
        hint: 'Type other characters by pasting them: write the clipboard, then paste in the app.',
      },
    );
  }
}

async function normalizeIosDensity(
  file: string,
  screen: { width: number; height: number },
  pixelDensity: number | undefined,
): Promise<void> {
  const [{ readPngSize }, { resizePngFile }, { computeDensityScaledScreenshotSize }] =
    await Promise.all([
      import('@agent-device/capture-kit/png-size'),
      import('@agent-device/capture-kit/png-resize'),
      import('@agent-device/capture-kit/screenshot-density'),
    ]);
  const size = await readPngSize(file);
  // The longer sides match whichever way the device has turned since the screen was read.
  const sourceDensity = Math.max(size.width, size.height) / Math.max(screen.width, screen.height);
  const target = computeDensityScaledScreenshotSize(size, sourceDensity, pixelDensity);
  if (target) await resizePngFile(file, target.width, target.height);
}

/** The planner works in a zero-origin box; a snapshot container's rect is in the same space. */
function relativeToScreen(
  rect: { x: number; y: number; width: number; height: number },
  screen: { width: number; height: number },
) {
  const width = Math.min(rect.width, screen.width);
  const height = Math.min(rect.height, screen.height);
  return {
    x: Math.max(0, Math.min(rect.x, screen.width - width)),
    y: Math.max(0, Math.min(rect.y, screen.height - height)),
    width,
    height,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function sdkWithoutAppLifecycle(command: string): AppError {
  return unsupported(
    command,
    'This build of the plugin bundles a @run-cloud/sdk without app launch and terminate (0.68.0 or later).',
    { hint: 'Update the plugin: agent-device plugins add @run-cloud/agent-device.' },
  );
}

function unsupported(
  command: string,
  message: string,
  details: Record<string, unknown> = {},
): AppError {
  return new AppError('UNSUPPORTED_OPERATION', message, {
    reason: PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason,
    command,
    ...details,
  });
}

// Only inspect a single unambiguous plain text field at the tap location.
function fieldAt(roots: SimulatorAccessibilityNode[], x: number, y: number) {
  const pending = [...roots];
  let field: SimulatorAccessibilityNode | undefined;
  while (pending.length) {
    const node = pending.pop()!;
    pending.push(...node.children);
    const b = node.bounds;
    if (
      node.role !== 'text-field' ||
      !b ||
      x < b.x ||
      x >= b.x + b.width ||
      y < b.y ||
      y >= b.y + b.height
    )
      continue;
    if (field || node.states.secure || !node.states.editable || node.states.focused === false)
      return;
    field = node;
  }
  return field;
}

// Ignore formatting and substitutions. Only missing characters match.
function isPartialValue(value: string, text: string): boolean {
  if (value.length >= text.length) return false;
  let index = 0;
  for (const char of text) {
    if (char === value[index]) index++;
  }
  return index === value.length;
}
