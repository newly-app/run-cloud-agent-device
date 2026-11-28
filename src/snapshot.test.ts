import { expect, test } from 'vitest';
import type { RawSnapshotNode } from '@agent-device/kernel/snapshot';
import { androidTree, iosTree } from './fake-runcloud.fixtures.ts';
import {
  androidPageSource,
  RUNCLOUD_ANDROID_TREE_PRODUCER,
  RUNCLOUD_IOS_TREE_PRODUCER,
  runCloudSnapshotFromTree,
} from './snapshot.ts';

test("an iOS tree becomes an acquisition of the AX reader's nodes, in points, under run.cloud's own producer", async () => {
  const result = (await runCloudSnapshotFromTree(iosTree(), 'rc_ios_1')) as unknown as {
    stage: string;
    acquisition: {
      producer: string;
      nodes: RawSnapshotNode[];
      viewport: unknown;
      lineage: unknown;
      residue: { kind: string; fact?: string }[];
    };
  };
  expect(result.stage).toBe('acquired');
  const { acquisition } = result;
  expect(acquisition.producer).toBe(RUNCLOUD_IOS_TREE_PRODUCER);
  expect(acquisition.lineage).toEqual({ targetId: 'rc_ios_1' });
  expect(acquisition.viewport).toEqual({
    kind: 'reported',
    rect: { x: 0, y: 0, width: 402, height: 874 },
  });
  expect(acquisition.residue).toContainEqual({ kind: 'unavailable-fact', fact: 'truncation' });
  const byLabel = (label: string) => acquisition.nodes.find((node) => node.label === label)!;
  expect(byLabel('Sign In')).toMatchObject({
    type: 'Button',
    identifier: 'sign-in',
    rect: { x: 20, y: 700, width: 362, height: 50 },
    enabled: true,
    depth: 1,
    parentIndex: 0,
  });
  expect(byLabel('Email')).toMatchObject({
    type: 'TextField',
    value: 'me@example.com',
    editable: true,
    password: false,
  });
  expect(byLabel('Password')).toMatchObject({ type: 'SecureTextField', password: true });
  expect(byLabel('Remember me')).toMatchObject({ type: 'Switch', checked: true });
});

test('an Android tree is read as uiautomator page source: class types, resource ids, pixels and the package', async () => {
  const result = (await runCloudSnapshotFromTree(androidTree(), 'rc_android_1')) as unknown as {
    backend: string;
    producer: string;
    nodes: RawSnapshotNode[];
    viewport?: { width: number; height: number };
  };
  expect(result).toMatchObject({
    backend: 'android',
    producer: RUNCLOUD_ANDROID_TREE_PRODUCER,
    viewport: { width: 1080, height: 2400 },
  });
  expect(result.nodes).toHaveLength(4);
  const button = result.nodes.find((node) => node.label === 'Sign In')!;
  expect(button).toMatchObject({
    type: 'android.widget.Button',
    identifier: 'com.example.demo:id/sign_in',
    bundleId: 'com.example.demo',
    rect: { x: 60, y: 2000, width: 960, height: 150 },
    enabled: true,
    hittable: true,
  });
  expect(
    result.nodes.find((node) => node.identifier === 'com.example.demo:id/email'),
  ).toMatchObject({
    type: 'android.widget.EditText',
    label: 'me@example.com',
    value: 'me@example.com',
    focused: true,
  });
  // A node named only by its content description keeps it as its label, escaped and read back intact.
  expect(result.nodes.find((node) => node.type === 'android.widget.ImageView')).toMatchObject({
    label: 'Logo <"&">',
  });
});

test('the page source escapes every attribute and writes bounds as uiautomator does', () => {
  const source = androidPageSource(androidTree().roots);
  expect(source).toContain('bounds="[60,2000][1020,2150]"');
  expect(source).toContain('content-desc="Logo &#60;&#34;&#38;&#34;&#62;"');
  expect(source.startsWith('<?xml')).toBe(true);
});

test('a tree read mid-launch with no screen size uses the last screen measured for its viewport', async () => {
  const tree = { ...iosTree(), screen: { width: 0, height: 0, unit: 'points' as const } };
  tree.roots[0]!.bounds = { x: 0, y: 0, width: 0, height: 0 };
  const result = (await runCloudSnapshotFromTree(tree, 'rc_ios_1', {
    width: 402,
    height: 874,
  })) as unknown as { acquisition: { viewport: unknown } };
  expect(result.acquisition.viewport).toEqual({
    kind: 'reported',
    rect: { x: 0, y: 0, width: 402, height: 874 },
  });
  const unknown = (await runCloudSnapshotFromTree(tree, 'rc_ios_1')) as unknown as {
    acquisition: { viewport: { kind: string } };
  };
  expect(unknown.acquisition.viewport.kind).toBe('missing');
});
