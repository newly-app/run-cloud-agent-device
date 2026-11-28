import type { SimulatorAccessibilityNode, SimulatorAccessibilitySnapshot } from '@run-cloud/sdk';
import type { IosTreeNode } from '@agent-device/capture-kit/ios-ax-tree';
import type { SnapshotRuntimeResult } from '@agent-device/contracts/interactor-types';
import type { ThirdPartySnapshotProducer } from '@agent-device/contracts/snapshot-producers';
import { acquireProviderKeyboard } from '@agent-device/contracts/tap-keyboard-occlusion';
import { snapshotViewportSizeFrom } from '@agent-device/kernel/rect';

/*
 * run.cloud answers one accessibility tree for both platforms (`accessibilityTree`): normalized roles
 * and states, bounds in the platform's own units (iOS points, Android pixels, the same units
 * agent-device addresses each platform in), and each node's native fields. Each platform's tree is
 * handed to the reader capture-kit and the WebDriver provider already use for that platform's native
 * shape, so a selector written against a local device resolves here from the same node facts.
 *
 * Producers: agent-device's known producer list is closed, and a third-party provider names its own
 * stable producer (`ThirdPartySnapshotProducer`). A capture from an unlisted producer gets no producer
 * facts, so the host treats it the way it treats Revyl's bare provider trees: no traversal depth, no
 * hittability, no truncation evidence, the general stable-capture quiet window and dense refs. That is
 * exactly what run.cloud's tree proves, so it carries its own names instead of borrowing Revyl's.
 */
export const RUNCLOUD_IOS_TREE_PRODUCER =
  'runcloud-ios-accessibility' as ThirdPartySnapshotProducer;
export const RUNCLOUD_ANDROID_TREE_PRODUCER =
  'runcloud-android-accessibility' as ThirdPartySnapshotProducer;

export type RunCloudScreen = { width: number; height: number };

/**
 * The screen a tree was measured on: iOS points or Android pixels, the units taps use. A tree read
 * while an app is still launching can report no usable size; that answers undefined.
 */
export function snapshotScreen(tree: SimulatorAccessibilitySnapshot): RunCloudScreen | undefined {
  const { width, height } = tree.screen;
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;
}

/** The tree as agent-device's snapshot; `screen` stands in when the tree reports no usable size. */
export async function runCloudSnapshotFromTree(
  tree: SimulatorAccessibilitySnapshot,
  sessionId: string,
  screen: RunCloudScreen | undefined = snapshotScreen(tree),
): Promise<SnapshotRuntimeResult> {
  return tree.platform === 'ios'
    ? await iosSnapshot(tree, sessionId, screen)
    : await androidSnapshot(tree, screen);
}

/**
 * iOS: run.cloud's nodes are rebuilt in the AX element shape capture-kit's AX tree reader takes (the
 * shape Revyl's and Limrun's trees arrive in), then flattened, interpreted and handed back as an
 * acquisition for the host to present. The viewport is the tree's own application root when it has a
 * usable box, else the screen run.cloud measured the tree on.
 */
async function iosSnapshot(
  tree: SimulatorAccessibilitySnapshot,
  sessionId: string,
  screen: RunCloudScreen | undefined,
): Promise<SnapshotRuntimeResult> {
  const [{ flattenIosTree, resolveIosAxTreeViewport }, { interpretIosNode }, acquisition] =
    await Promise.all([
      import('@agent-device/capture-kit/ios-ax-tree'),
      import('@agent-device/capture-kit/ios-node-interpretation'),
      import('@agent-device/capture-kit/ios-snapshot-acquisition'),
    ]);
  const roots = tree.roots.map(toIosTreeNode);
  const viewport = resolveIosAxTreeViewport(roots, screen);
  return acquisition.createIosSnapshotAcquisition({
    producer: RUNCLOUD_IOS_TREE_PRODUCER,
    ...acquireProviderKeyboard({
      nodes: flattenIosTree(roots).map((node) => interpretIosNode(node)),
      viewport: viewport.kind === 'missing' ? null : viewport.rect,
    }),
    viewport,
    lineage: { targetId: sessionId },
  });
}

/** run.cloud's normalized role as the XCUIElement type name the AX reader expects, when the native type is absent. */
const IOS_TYPES: Readonly<Partial<Record<SimulatorAccessibilityNode['role'], string>>> = {
  application: 'Application',
  window: 'Window',
  dialog: 'Sheet',
  alert: 'Alert',
  group: 'Group',
  'scroll-view': 'ScrollView',
  list: 'Table',
  'list-item': 'Cell',
  text: 'StaticText',
  heading: 'StaticText',
  button: 'Button',
  link: 'Link',
  image: 'Image',
  'text-field': 'TextField',
  checkbox: 'CheckBox',
  switch: 'Switch',
  'radio-button': 'RadioButton',
  slider: 'Slider',
  'progress-indicator': 'ProgressIndicator',
  tab: 'Button',
  'tab-bar': 'TabBar',
  toolbar: 'Toolbar',
  menu: 'Menu',
  'menu-item': 'MenuItem',
  'web-view': 'WebView',
  keyboard: 'Keyboard',
  other: 'Other',
};

export function toIosTreeNode(node: SimulatorAccessibilityNode): IosTreeNode {
  const native = node.native.platform === 'ios' ? node.native : undefined;
  const secure = node.states.secure;
  const type =
    native?.type ??
    (secure && node.role === 'text-field' ? 'SecureTextField' : (IOS_TYPES[node.role] ?? 'Other'));
  const checked = node.states.checked;
  return {
    type,
    ...(native?.subrole
      ? { subrole: native.subrole }
      : secure
        ? { subrole: 'AXSecureTextField' }
        : {}),
    ...(native?.roleDescription ? { role_description: native.roleDescription } : {}),
    label: node.label,
    // A switch with no value of its own reads its checked state from 1 or 0, as the Apple tree reports it.
    value: node.value ?? (typeof checked === 'boolean' ? (checked ? '1' : '0') : null),
    identifier: node.identifier,
    ...(node.bounds ? { frame: { ...node.bounds } } : {}),
    enabled: node.states.enabled,
    ...(node.states.selected === true ? { selected: true } : {}),
    ...(node.role === 'heading' ? { traits: ['Header'] } : {}),
    children: node.children.map(toIosTreeNode),
  };
}

/**
 * Android: run.cloud's nodes carry uiautomator's own node info (class, package, resource id, content
 * description and the boolean states), so they are written back as the page-source XML that the
 * WebDriver-backed Android devices answer and read by that same parser, system-bar labelling
 * included. The keyboard is observed from the tree against the screen run.cloud measured it on.
 */
async function androidSnapshot(
  tree: SimulatorAccessibilitySnapshot,
  screen: RunCloudScreen | undefined,
): Promise<SnapshotRuntimeResult> {
  const [{ parseWebDriverAndroidSnapshotNodes }, { stampSnapshotIdentity }] = await Promise.all([
    import('@agent-device/provider-webdriver/android-snapshot'),
    import('@agent-device/contracts/snapshot-producers'),
  ]);
  const box = screen === undefined ? undefined : { x: 0, y: 0, ...screen };
  const viewport = snapshotViewportSizeFrom(box);
  const { nodes, keyboard } = acquireProviderKeyboard({
    nodes: parseWebDriverAndroidSnapshotNodes(androidPageSource(tree.roots)),
    viewport: viewport === undefined || box === undefined ? null : box,
  });
  return stampSnapshotIdentity(
    { nodes, keyboard, ...(viewport === undefined ? {} : { viewport }) },
    { backend: 'android', producer: RUNCLOUD_ANDROID_TREE_PRODUCER },
  ) satisfies SnapshotRuntimeResult;
}

const ANDROID_CLASSES: Readonly<Partial<Record<SimulatorAccessibilityNode['role'], string>>> = {
  button: 'android.widget.Button',
  text: 'android.widget.TextView',
  heading: 'android.widget.TextView',
  image: 'android.widget.ImageView',
  'text-field': 'android.widget.EditText',
  checkbox: 'android.widget.CheckBox',
  switch: 'android.widget.Switch',
  'radio-button': 'android.widget.RadioButton',
  slider: 'android.widget.SeekBar',
  'progress-indicator': 'android.widget.ProgressBar',
  'scroll-view': 'android.widget.ScrollView',
  list: 'androidx.recyclerview.widget.RecyclerView',
  'web-view': 'android.webkit.WebView',
};

/** The tree as uiautomator's page-source XML, one element per node. */
export function androidPageSource(roots: readonly SimulatorAccessibilityNode[]): string {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', '<hierarchy>'];
  const visit = (node: SimulatorAccessibilityNode) => {
    const attributes = androidAttributes(node)
      .map(([name, value]) => `${name}="${escapeXml(value)}"`)
      .join(' ');
    if (node.children.length === 0) {
      lines.push(`<node ${attributes}/>`);
      return;
    }
    lines.push(`<node ${attributes}>`);
    for (const child of node.children) visit(child);
    lines.push('</node>');
  };
  for (const root of roots) visit(root);
  lines.push('</hierarchy>');
  return lines.join('\n');
}

function androidAttributes(node: SimulatorAccessibilityNode): Array<[string, string]> {
  const native = node.native.platform === 'android' ? node.native : undefined;
  const states = node.states;
  const description = native?.contentDescription ?? null;
  // An editable field's text is its value; anything else shows its label, unless the label is only
  // its content description, which uiautomator reports apart from the text.
  const text = states.editable
    ? (node.value ?? '')
    : node.label !== null && node.label !== description
      ? node.label
      : '';
  const attributes: Array<[string, string | boolean | null | undefined]> = [
    ['class', native?.className ?? ANDROID_CLASSES[node.role] ?? 'android.view.View'],
    ['package', native?.packageName],
    ['resource-id', native?.resourceId ?? node.identifier],
    ['text', text],
    ['content-desc', description],
    ['checkable', native?.checkable ?? typeof states.checked === 'boolean'],
    ['checked', typeof states.checked === 'boolean' ? states.checked : undefined],
    ['clickable', states.clickable],
    ['enabled', states.enabled],
    ['focusable', states.focusable],
    ['focused', states.focused],
    ['long-clickable', native?.longClickable],
    ['password', native?.password ?? states.secure],
    ['scrollable', states.scrollable],
    ['selected', states.selected],
    ['editable', states.editable],
    ['bounds', node.bounds ? androidBounds(node.bounds) : undefined],
  ];
  return attributes.flatMap(([name, value]) =>
    value === undefined || value === null ? [] : [[name, String(value)] as [string, string]],
  );
}

function androidBounds(bounds: NonNullable<SimulatorAccessibilityNode['bounds']>): string {
  const left = Math.round(bounds.x);
  const top = Math.round(bounds.y);
  const right = Math.round(bounds.x + bounds.width);
  const bottom = Math.round(bounds.y + bounds.height);
  return `[${left},${top}][${right},${bottom}]`;
}

function escapeXml(value: string): string {
  return value.replaceAll(/[<>&"'\n\r\t]/g, (char) => `&#${char.charCodeAt(0)};`);
}
