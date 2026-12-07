import { deflateSync } from 'node:zlib';
import type {
  SimulatorAccessibilityNode,
  SimulatorAccessibilitySnapshot,
  SimulatorSession,
} from '@run-cloud/sdk';
import type { RunCloudApi, RunCloudSimulators } from './client.ts';
import type { RunCloudPlatform } from './device.ts';

export type FakeCall = { platform: RunCloudPlatform; method: string; args: unknown[] };

/** An error shaped like `@run-cloud/sdk`'s RunCloudError, which the plugin reads by shape. */
export class FakeRunCloudError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly code?: string;
  constructor(status: number, detail: string, code?: string) {
    super(`run.cloud API ${status}: ${detail}`);
    this.name = 'RunCloudError';
    this.status = status;
    this.detail = detail;
    if (code) this.code = code;
  }
}

export type FakeRunCloudOptions = {
  /** Reads before a created session turns active (0: active at once). */
  activeAfter?: number;
  /** The create fails like this; `afterCreating` makes the session first, as a lost answer would. */
  failCreate?: { status: number; code?: string; afterCreating?: boolean };
  /** The SDK predates app launch and terminate. */
  withoutAppLifecycle?: boolean;
  /** What the install answers in the asset's metadata. */
  installMetadata?: Record<string, unknown>;
  /** The screenshot's pixel size; the iOS screen is 402x874 points. */
  screenshotSize?: { width: number; height: number };
  launchError?: FakeRunCloudError;
  /** Each `true` fails one delete, in order. */
  failDelete?: boolean[];
  /** Every call fails with run.cloud's 401 for a session token it no longer accepts. */
  rejectToken?: boolean;
};

export const IOS_SCREEN = { width: 402, height: 874 };
export const ANDROID_SCREEN = { width: 1080, height: 2400 };

export function fakeRunCloud(options: FakeRunCloudOptions = {}) {
  const calls: FakeCall[] = [];
  const sessions = new Map<string, SimulatorSession & { reads: number }>();
  const byKey = new Map<string, string>();
  let clipboard = '';
  let created = 0;
  const simulators = (platform: RunCloudPlatform): RunCloudSimulators => {
    const record = (method: string, ...args: unknown[]) => calls.push({ platform, method, args });
    const ack = (action: string, result: unknown = {}) => ({
      ok: true,
      requestId: `req_${calls.length}`,
      sessionId: 'x',
      platform,
      action,
      status: 'completed',
      result,
    });
    const api: Record<string, unknown> = {
      create: async (create: Record<string, unknown>) => {
        record('create', create);
        const key = create.idempotencyKey as string | undefined;
        if (key && byKey.has(key)) return sessions.get(byKey.get(key)!)!;
        const make = () => {
          created += 1;
          const session = {
            id: `rc_${platform}_${created}`,
            orgId: 'org',
            platform,
            status: options.activeAfter ? 'queued' : 'active',
            tags: (create.tags as Record<string, string>) ?? {},
            codec: 'auto',
            stream: {},
            createdAt: new Date(0).toISOString(),
            platformVersion: platform === 'ios' ? '26.5' : null,
            reads: 0,
          } as unknown as SimulatorSession & { reads: number };
          sessions.set(session.id, session);
          if (key) byKey.set(key, session.id);
          return session;
        };
        if (options.failCreate) {
          if (options.failCreate.afterCreating) make();
          throw new FakeRunCloudError(
            options.failCreate.status,
            'create failed',
            options.failCreate.code,
          );
        }
        return make();
      },
      get: async (id: string) => {
        record('get', id);
        const session = sessions.get(id)!;
        session.reads += 1;
        if (session.status === 'queued' && session.reads >= (options.activeAfter ?? 0)) {
          session.status = 'active';
        }
        return session;
      },
      list: async (list: { tags?: Record<string, string> } = {}) => {
        record('list', list);
        return [...sessions.values()].filter(
          (session) =>
            session.platform === platform &&
            session.status !== 'released' &&
            Object.entries(list.tags ?? {}).every(([key, value]) => session.tags[key] === value),
        );
      },
      delete: async (id: string) => {
        record('delete', id);
        if (options.failDelete?.shift())
          throw new FakeRunCloudError(503, 'release pending', 'simulator_release_pending');
        const session = sessions.get(id);
        if (!session) throw new FakeRunCloudError(404, 'no such session');
        session.status = 'released';
        return session;
      },
      install: async (id: string, blob: Blob, install: { filename?: string }) => {
        record('install', id, { filename: install.filename, size: blob.size });
        return {
          ok: true,
          platform,
          sessionId: id,
          asset: { id: 'asset_1', metadata: options.installMetadata ?? {} },
        };
      },
      openUrl: async (id: string, url: string) => {
        record('openUrl', id, url);
        return { ok: true, platform, sessionId: id, device: 'd', leaseId: 'l', url };
      },
      keepAlive: async (id: string) => {
        record('keepAlive', id);
        if (sessions.get(id)?.status === 'released') {
          throw new FakeRunCloudError(404, 'no active session', 'active_session_not_found');
        }
        return {};
      },
      tap: async (id: string, point: unknown) => (record('tap', id, point), ack('tap')),
      swipe: async (id: string, from: unknown, to: unknown, swipe: { durationMs?: number }) => (
        record('swipe', id, from, to, swipe.durationMs),
        ack('swipe')
      ),
      gesture: async (id: string, steps: unknown, gesture: { timeoutMs?: number } = {}) => (
        record('gesture', id, steps, gesture.timeoutMs),
        ack('gesture')
      ),
      typeText: async (id: string, text: string) => (record('typeText', id, text), ack('typeText')),
      pressKey: async (id: string, key: string, press: { modifiers?: string[] } = {}) => (
        record('pressKey', id, key, press.modifiers ?? []),
        ack('pressKey')
      ),
      pressButton: async (id: string, button: string) => (
        record('pressButton', id, button),
        ack('pressButton')
      ),
      rotate: async (id: string, orientation: string) => (
        record('rotate', id, orientation),
        ack('rotate')
      ),
      getClipboard: async (id: string) => (
        record('getClipboard', id),
        ack('getClipboard', { text: clipboard })
      ),
      setClipboard: async (id: string, text: string) => {
        record('setClipboard', id, text);
        clipboard = text;
        return ack('setClipboard');
      },
      accessibilityTree: async (id: string) => {
        record('accessibilityTree', id);
        return platform === 'ios' ? iosTree() : androidTree();
      },
      screenshot: async (id: string) => {
        record('screenshot', id);
        const size =
          options.screenshotSize ??
          (platform === 'ios'
            ? { width: IOS_SCREEN.width * 3, height: IOS_SCREEN.height * 3 }
            : ANDROID_SCREEN);
        return png(size.width, size.height);
      },
    };
    if (!options.withoutAppLifecycle) {
      api.launchApp = async (
        id: string,
        bundleId: string,
        launch: Record<string, unknown> = {},
      ) => {
        const { signal: _signal, ...rest } = launch;
        record('launchApp', id, bundleId, rest);
        if (options.launchError) throw options.launchError;
        return { ok: true, platform, sessionId: id, bundleId };
      };
      api.terminateApp = async (id: string, bundleId: string) => {
        record('terminateApp', id, bundleId);
        return { ok: true, platform, sessionId: id, bundleId };
      };
    }
    for (const [name, call] of Object.entries(api)) {
      api[name] = async (...args: unknown[]) => {
        if (options.rejectToken) {
          throw new FakeRunCloudError(401, 'session token rejected', 'invalid_session_token');
        }
        return await (call as (...args: unknown[]) => Promise<unknown>)(...args);
      };
    }
    return api as unknown as RunCloudSimulators;
  };
  const api: RunCloudApi = { ios: simulators('ios'), android: simulators('android') };
  return {
    api,
    calls,
    sessions,
    called: (method: string) => calls.filter((call) => call.method === method),
  };
}

const states = (overrides: Partial<SimulatorAccessibilityNode['states']> = {}) => ({
  enabled: true,
  focused: null,
  selected: null,
  checked: null,
  expanded: null,
  focusable: null,
  clickable: null,
  scrollable: null,
  editable: false,
  secure: false,
  ...overrides,
});

const iosNative = (type: string | null) => ({
  platform: 'ios' as const,
  type,
  roleDescription: null,
  subrole: null,
  title: null,
  help: null,
});

export function iosTree(): SimulatorAccessibilitySnapshot {
  const node = (
    id: string,
    role: SimulatorAccessibilityNode['role'],
    fields: Partial<SimulatorAccessibilityNode>,
  ): SimulatorAccessibilityNode => ({
    id,
    path: id,
    role,
    label: null,
    value: null,
    identifier: null,
    bounds: null,
    states: states(),
    native: iosNative(null),
    children: [],
    ...fields,
  });
  return {
    schemaVersion: 1,
    platform: 'ios',
    capturedAt: new Date(0).toISOString(),
    screen: { ...IOS_SCREEN, unit: 'points' },
    nodeCount: 4,
    truncated: false,
    roots: [
      node('0', 'application', {
        label: 'Demo',
        bounds: { x: 0, y: 0, ...IOS_SCREEN },
        native: iosNative('Application'),
        children: [
          node('0.0', 'button', {
            label: 'Sign In',
            identifier: 'sign-in',
            bounds: { x: 20, y: 700, width: 362, height: 50 },
            native: iosNative('Button'),
          }),
          node('0.1', 'text-field', {
            label: 'Email',
            value: 'me@example.com',
            identifier: 'email',
            bounds: { x: 20, y: 300, width: 362, height: 44 },
            states: states({ editable: true }),
          }),
          node('0.2', 'text-field', {
            label: 'Password',
            bounds: { x: 20, y: 360, width: 362, height: 44 },
            states: states({ editable: true, secure: true }),
          }),
          node('0.3', 'switch', {
            label: 'Remember me',
            bounds: { x: 300, y: 420, width: 51, height: 31 },
            states: states({ checked: true }),
          }),
        ],
      }),
    ],
  };
}

const androidNative = (fields: Partial<Record<string, unknown>> = {}) => ({
  platform: 'android' as const,
  className: null,
  packageName: 'com.example.demo',
  resourceId: null,
  contentDescription: null,
  checkable: false,
  longClickable: false,
  password: false,
  ...fields,
});

export function androidTree(): SimulatorAccessibilitySnapshot {
  const node = (
    id: string,
    role: SimulatorAccessibilityNode['role'],
    fields: Partial<SimulatorAccessibilityNode>,
  ): SimulatorAccessibilityNode =>
    ({
      id,
      path: id,
      role,
      label: null,
      value: null,
      identifier: null,
      bounds: null,
      states: states({
        clickable: false,
        focusable: false,
        focused: false,
        selected: false,
        scrollable: false,
      }),
      native: androidNative(),
      children: [],
      ...fields,
    }) as SimulatorAccessibilityNode;
  return {
    schemaVersion: 1,
    platform: 'android',
    capturedAt: new Date(0).toISOString(),
    screen: { ...ANDROID_SCREEN, unit: 'pixels' },
    nodeCount: 4,
    truncated: false,
    roots: [
      node('0', 'group', {
        bounds: { x: 0, y: 0, ...ANDROID_SCREEN },
        native: androidNative({ className: 'android.widget.FrameLayout' }),
        children: [
          node('0.0', 'button', {
            label: 'Sign In',
            identifier: 'com.example.demo:id/sign_in',
            bounds: { x: 60, y: 2000, width: 960, height: 150 },
            states: states({
              clickable: true,
              focusable: true,
              focused: false,
              selected: false,
              scrollable: false,
            }),
            native: androidNative({
              className: 'android.widget.Button',
              resourceId: 'com.example.demo:id/sign_in',
            }),
          }),
          node('0.1', 'text-field', {
            label: 'Email',
            value: 'me@example.com',
            bounds: { x: 60, y: 800, width: 960, height: 140 },
            states: states({
              editable: true,
              clickable: true,
              focusable: true,
              focused: true,
              selected: false,
              scrollable: false,
            }),
            native: androidNative({
              className: 'android.widget.EditText',
              resourceId: 'com.example.demo:id/email',
            }),
          }),
          node('0.2', 'image', {
            label: 'Logo <"&">',
            bounds: { x: 390, y: 200, width: 300, height: 300 },
            native: androidNative({
              className: 'android.widget.ImageView',
              contentDescription: 'Logo <"&">',
            }),
          }),
        ],
      }),
    ],
  };
}

/** A valid, blank RGBA PNG of the given size. */
export function png(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
