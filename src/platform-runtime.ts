import type {
  AppDeploymentInput,
  AppDeploymentResult,
  DeployMaterializedAppInput,
  MaterializeAppSourceInput,
} from '@agent-device/contracts/app-deployment-runtime';
import { appEventRuntimeOperationFacts } from '@agent-device/contracts/app-event-runtime';
import {
  bindDirectApplicationLifecycle,
  bindProviderApplicationLifecycleInteractor,
} from '@agent-device/contracts/application-lifecycle-interaction';
import {
  applicationLifecycleOperationFacts,
  availableApplicationLifecycleOperations,
} from '@agent-device/contracts/application-lifecycle-runtime';
import { backRuntimeOperationFacts } from '@agent-device/contracts/back-runtime';
import { clipboardRuntimeOperationFacts } from '@agent-device/contracts/clipboard-runtime';
import type { ProviderDeviceInstallResult } from '@agent-device/contracts/device';
import {
  bindProviderFocusInteractor,
  focusRuntimeOperationFacts,
} from '@agent-device/contracts/focus-runtime';
import {
  bindProviderGestureInteractor,
  gestureRuntimeOperationFacts,
} from '@agent-device/contracts/gesture-runtime';
import { bindAdmittedProviderInteractorOperations } from '@agent-device/contracts/interactor-operation-binding';
import { INTERACTOR_OPERATIONS } from '@agent-device/contracts/interactor-operation-catalog';
import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import { orientationRuntimeOperationFacts } from '@agent-device/contracts/orientation-runtime';
import {
  type DeviceBinding,
  PLATFORM_RUNTIME_REASONS,
  providerRuntimeOwner,
  type RuntimeFacts,
  type RuntimeOperationFact,
  type RuntimeOperationUnavailability,
  sameRuntimeOwner,
  unavailableFact,
} from '@agent-device/contracts/platform-runtime';
import type {
  PlatformRuntimeHost,
  PlatformRuntimeOperations,
  PlatformRuntimeOwner,
} from '@agent-device/contracts/platform-runtime-operations';
import { createUnavailablePlatformRuntimeFacts } from '@agent-device/contracts/platform-runtime-unavailable';
import {
  bindProviderScreenshotInteractor,
  defaultCaptureOnly,
  screenshotRuntimeOperationFacts,
} from '@agent-device/contracts/screenshot-runtime';
import {
  bindProviderScrollInteractor,
  scrollRuntimeOperationFacts,
} from '@agent-device/contracts/scroll-runtime';
import {
  bindProviderSnapshotInteractor,
  snapshotRuntimeOperationFacts,
} from '@agent-device/contracts/snapshot-runtime';
import { systemButtonRuntimeOperationFacts } from '@agent-device/contracts/system-button-runtime';
import {
  bindProviderTouchInteractor,
  touchRuntimeOperationFacts,
} from '@agent-device/contracts/touch-runtime';
import {
  bindProviderTypeTextInteractor,
  typeTextRuntimeOperationFacts,
} from '@agent-device/contracts/type-text-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { setTimeout as sleep } from 'node:timers/promises';
import { isSupportedRunCloudDevice, parseRunCloudDeviceId, RUNCLOUD_PROVIDER } from './device.ts';

const available = Object.freeze({ available: true } as const);
const unsupported = (hint: string) =>
  unavailableFact(PLATFORM_RUNTIME_REASONS.unsupportedProviderMode.reason, hint);

/** Every operation's verdict when the device names no live run.cloud session. */
const liveSessionUnavailable = unavailableFact(
  PLATFORM_RUNTIME_REASONS.ownerCapabilityMissing.reason,
  'run.cloud requires a live session for this device; open it again to start one.',
);

// What a live run.cloud session does not serve through agent-device, each with where to go instead.
const GAPS = {
  appLog: unsupported(
    'run.cloud does not stream app logs to agent-device; `runcloud ios logs` and `runcloud android logs` read them.',
  ),
  apps: unsupported(
    'run.cloud does not list installed apps; open an app by its bundle id or package name.',
  ),
  appState: unsupported('run.cloud does not report the foreground app.'),
  network: unsupported('run.cloud does not capture network traffic for agent-device.'),
  screenRecording: unsupported(
    'Screen recording is not wired to agent-device; @run-cloud/sdk startRecording and stopRecording record a session.',
  ),
  viewport: unsupported('run.cloud devices keep their screen size.'),
  iosBack: unsupported("iOS has no system back button; click the app's own back control."),
  orientationUnlock: unsupported(
    'run.cloud rotates to a named orientation; it does not hand rotation back to the sensor.',
  ),
  elementText: unsupported('run.cloud devices read element text from the captured tree only.'),
  fold: unsupported('run.cloud devices have no hinge.'),
  telephony: unsupported('run.cloud devices have no telephony.'),
  tvRemote: unsupported('run.cloud devices have no TV remote.'),
  keyboard: unsupported(
    'run.cloud does not expose keyboard status or dismissal; type, fill and back are available.',
  ),
  systemButton: unsupported('run.cloud devices press home and the app switcher only.'),
  settings: unsupported(
    "agent-device's settings are not mapped to run.cloud yet; @run-cloud/sdk sets appearance, location and permissions directly.",
  ),
  alert: unsupported(
    'run.cloud has no alert surface of its own; a system alert appears in the snapshot tree.',
  ),
  audioProbe: unsupported('run.cloud does not expose the audio probe.'),
  perf: unsupported('run.cloud does not expose performance captures.'),
  shutdown: unsupported(
    'run.cloud owns the device lifecycle; closing the lease releases the session.',
  ),
  customSnapshotActions: unsupported(
    'Custom snapshot actions need the Apple runner, which run.cloud devices do not expose.',
  ),
  pushNotification: unsupported(
    'Push notifications are not wired to agent-device; @run-cloud/sdk sendPush sends one.',
  ),
  uninstall: unsupported(
    'App uninstall is unavailable on run.cloud devices; a new session starts clean.',
  ),
  headless: unsupported('Headless boot is unavailable for provider-owned devices.'),
  runtimeHints: unsupported('Runtime hints are not applied to provider-owned devices.'),
  appleRunner: unsupported('Apple runner preparation is unavailable on run.cloud devices.'),
  portReverse: unsupported(
    'run.cloud devices reach a local port through a run.cloud tunnel, not agent-device port reverse.',
  ),
  gesture: unsupported(
    'run.cloud gestures touch with at most two fingers and report no gesture frame of their own.',
  ),
  touch: unsupported('run.cloud taps, long-presses and fills at points.'),
} satisfies Record<string, RuntimeOperationUnavailability>;

export type RunCloudPlatformRuntimeOwnerOptions = Readonly<{
  host: PlatformRuntimeHost;
  runtimeInstance: string;
  ownsDevice(device: DeviceInfo): boolean;
  hasLiveSession(device: DeviceInfo): boolean;
  getInteractor(device: DeviceInfo, runner?: RunnerContext): Interactor | undefined;
  installApp(
    device: DeviceInfo,
    appPath: string,
    appHint: string | undefined,
  ): Promise<ProviderDeviceInstallResult | undefined>;
}>;

function lifecycleFacts(cell: RuntimeOperationFact) {
  return applicationLifecycleOperationFacts({
    resolveOpenTarget: cell,
    prepareApplicationOpen: cell,
    openApplication: cell,
    applyRuntimeHints: GAPS.runtimeHints,
    clearRuntimeHints: GAPS.runtimeHints,
    closeApplication: cell,
    finalizeApplicationClose: cell,
    prepareAppleRunner: GAPS.appleRunner,
    configureProviderPortReverse: GAPS.portReverse,
  });
}

function gestureFacts(cell: RuntimeOperationFact) {
  return gestureRuntimeOperationFacts({
    unsupported: cell.available ? GAPS.gesture : liveSessionUnavailable,
    plan: cell,
    directionalFling: cell,
    multiTouch: cell,
    targetAuthoredDrag: cell,
  });
}

/** What a run.cloud device serves: everything through its one interactor, or nothing without a live session. */
export function runCloudRuntimeFacts(
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  live: boolean,
): RuntimeFacts<PlatformRuntimeOperations> {
  const cell: RuntimeOperationFact =
    live && isSupportedRunCloudDevice(device) ? available : liveSessionUnavailable;
  const gap = (fact: RuntimeOperationUnavailability) =>
    cell.available ? fact : liveSessionUnavailable;
  const android = parseRunCloudDeviceId(device.id)?.platform === 'android';
  const base = createUnavailablePlatformRuntimeFacts(device, owner, {
    appLog: gap(GAPS.appLog),
    apps: gap(GAPS.apps),
    appState: gap(GAPS.appState),
    network: gap(GAPS.network),
    screenRecording: gap(GAPS.screenRecording),
    screenshot: liveSessionUnavailable,
    snapshot: liveSessionUnavailable,
    viewport: gap(GAPS.viewport),
    focus: liveSessionUnavailable,
    gesture: gap(GAPS.gesture),
    scroll: liveSessionUnavailable,
    typeText: liveSessionUnavailable,
    touch: gap(GAPS.touch),
    elementText: gap(GAPS.elementText),
    back: liveSessionUnavailable,
    orientation: liveSessionUnavailable,
    fold: GAPS.fold,
    telephony: GAPS.telephony,
    tvRemote: GAPS.tvRemote,
    keyboard: gap(GAPS.keyboard),
    clipboard: liveSessionUnavailable,
    systemButton: gap(GAPS.systemButton),
    triggerAppEvent: liveSessionUnavailable,
    settings: gap(GAPS.settings),
    readAlert: gap(GAPS.alert),
    awaitAlert: gap(GAPS.alert),
    acceptAlert: gap(GAPS.alert),
    dismissAlert: gap(GAPS.alert),
    audioProbeCapture: gap(GAPS.audioProbe),
    audioProbeQuery: gap(GAPS.audioProbe),
    perf: gap(GAPS.perf),
    readiness: liveSessionUnavailable,
    shutdown: gap(GAPS.shutdown),
    lifecycle: lifecycleFacts(cell),
  });
  return Object.freeze({
    device: base.device,
    operations: Object.freeze({
      ...base.operations,
      ...snapshotRuntimeOperationFacts({
        capture: cell,
        customActions: gap(GAPS.customSnapshotActions),
        withoutActiveApp: cell,
      }),
      ...screenshotRuntimeOperationFacts({ capture: cell }),
      ...focusRuntimeOperationFacts({ focus: cell }),
      ...typeTextRuntimeOperationFacts({ type: cell }),
      ...touchRuntimeOperationFacts({
        unsupported: gap(GAPS.touch),
        tap: cell,
        longPress: cell,
        fill: cell,
      }),
      ...scrollRuntimeOperationFacts({ scroll: cell }),
      ...gestureFacts(cell),
      ...backRuntimeOperationFacts({ back: android ? cell : gap(GAPS.iosBack) }),
      ...orientationRuntimeOperationFacts({
        orientation: cell,
        unlock: gap(GAPS.orientationUnlock),
      }),
      ...clipboardRuntimeOperationFacts({
        unsupported: liveSessionUnavailable,
        read: cell,
        write: cell,
      }),
      // An app event is a deep link, which run.cloud opens as it opens `open <url>`.
      ...appEventRuntimeOperationFacts({ triggerAppEvent: cell }),
      ...systemButtonRuntimeOperationFacts({
        unsupported: gap(GAPS.systemButton),
        home: cell,
        appSwitcher: cell,
      }),
      ensureReady: cell,
      bootTarget: cell,
      bootTargetHeadless: gap(GAPS.headless),
      deployApp: cell,
      materializeAppSource: cell,
      deployMaterializedApp: cell,
      sendPushNotification: gap(GAPS.pushNotification),
      uninstallApp: gap(GAPS.uninstall),
    }),
  });
}

export function createRunCloudPlatformRuntimeOwner(
  options: RunCloudPlatformRuntimeOwnerOptions,
): PlatformRuntimeOwner {
  const owner = providerRuntimeOwner(RUNCLOUD_PROVIDER, options.runtimeInstance);
  const ownsDevice = (device: DeviceInfo) =>
    isSupportedRunCloudDevice(device) && options.ownsDevice(device);
  const live = (device: DeviceInfo) => ownsDevice(device) && options.hasLiveSession(device);
  return Object.freeze({
    owner,
    ownsDevice,
    inspectFacts: async (device) => runCloudRuntimeFacts(owner, device, live(device)),
    bind: async (request) => {
      if (request.intent.kind === 'exact-owner' && !sameRuntimeOwner(request.intent.owner, owner)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'run.cloud runtime owner identity does not match',
        );
      }
      if (!isSupportedRunCloudDevice(request.device)) {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          'run.cloud serves the iOS Simulators and Android emulators it started',
        );
      }
      if (!live(request.device)) {
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'The run.cloud session for this device is no longer live',
          {
            reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason,
          },
        );
      }
      return bindRunCloudDevice(options, owner, request.device, request.scope.signal);
    },
    shutdown: async () => undefined,
  });
}

function bindRunCloudDevice(
  options: RunCloudPlatformRuntimeOwnerOptions,
  owner: ReturnType<typeof providerRuntimeOwner>,
  device: DeviceInfo,
  signal: AbortSignal,
): DeviceBinding<PlatformRuntimeOperations> {
  const facts = runCloudRuntimeFacts(owner, device, true);
  const resolveInteractor = (runner: RunnerContext) => options.getInteractor(device, runner);
  const interactor = { device, signal, resolveInteractor };
  const install = async (
    appPath: string,
    appHint: string | undefined,
  ): Promise<AppDeploymentResult> => {
    const result = await options.installApp(device, appPath, appHint);
    if (!result) {
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'The run.cloud session for this device is no longer live.',
        {
          reason: PLATFORM_RUNTIME_REASONS.providerSessionUnavailable.reason,
        },
      );
    }
    return result;
  };
  const operations = {
    ensureReady: async () => ({ ...device, booted: true }),
    bootTarget: async () => ({ ...device, booted: true }),
    ...availableApplicationLifecycleOperations(
      bindDirectApplicationLifecycle({
        owner: 'run.cloud',
        openTargetIdentity: 'bundle-id',
        // run.cloud's launch takes `terminateRunning`, so a relaunch restarts the app in one call.
        closeBeforeRelaunch: false,
        binding: bindProviderApplicationLifecycleInteractor(interactor),
      }),
      lifecycleFacts(available),
    ),
    ...bindProviderSnapshotInteractor({
      ...interactor,
      presentIosAcquisition: options.host.snapshot.presentIosAcquisition,
    }),
    ...bindProviderScreenshotInteractor({
      ...interactor,
      captureCapabilities: defaultCaptureOnly('run.cloud captures through its screenshot endpoint'),
    }),
    ...bindProviderFocusInteractor(interactor),
    ...bindProviderTypeTextInteractor(interactor),
    ...bindProviderTouchInteractor({
      ...interactor,
      facts: facts.operations,
      pause: async (milliseconds) => await sleep(milliseconds, undefined, { signal }),
    }),
    ...bindProviderScrollInteractor(interactor),
    ...bindProviderGestureInteractor({ ...interactor, facts: facts.operations }),
    ...bindAdmittedProviderInteractorOperations({
      operations: INTERACTOR_OPERATIONS,
      ...interactor,
      facts: facts.operations,
    }),
    deployApp: async (input: AppDeploymentInput) => await install(input.appPath, input.app),
    materializeAppSource: async (input: MaterializeAppSourceInput) =>
      device.platform === 'apple'
        ? await options.host.appleDeployment.prepareArtifact(input, { signal })
        : await options.host.androidDeployment.prepareArtifact(input, { signal }),
    deployMaterializedApp: async (input: DeployMaterializedAppInput) =>
      await install(input.artifact.installablePath, input.artifact.bundleId),
  } satisfies Partial<DeviceBinding<PlatformRuntimeOperations>['operations']>;
  return Object.freeze({
    device,
    owner,
    facts,
    operations: Object.freeze(operations),
    [Symbol.asyncDispose]: async () => undefined,
  });
}
