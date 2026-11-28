import { expect, test } from 'vitest';
import { AppError } from '@agent-device/kernel/errors';
import { requireSecureApiUrl, runCloudFailure } from './client.ts';
import { FakeRunCloudError } from './fake-runcloud.fixtures.ts';

test("run.cloud's failures map to the agent-device codes a caller acts on, keeping run.cloud's own details", () => {
  expect(runCloudFailure('tap', new FakeRunCloudError(401, 'bad key'))).toMatchObject({
    code: 'UNAUTHORIZED',
    details: { status: 401, hint: expect.stringMatching(/RUN_CLOUD_API_KEY/) },
  });
  expect(
    runCloudFailure('verify', new FakeRunCloudError(403, 'public address only', 'edge_required')),
  ).toMatchObject({
    code: 'INVALID_ARGS',
    details: { hint: expect.stringMatching(/RUN_CLOUD_API_URL/) },
  });
  expect(
    runCloudFailure('create', new FakeRunCloudError(400, 'bad model', 'invalid_simulator_options')),
  ).toMatchObject({
    code: 'INVALID_ARGS',
    details: { runCloudCode: 'invalid_simulator_options' },
  });
  expect(
    runCloudFailure('app terminate', new FakeRunCloudError(404, 'Route not found')),
  ).toMatchObject({
    code: 'UNSUPPORTED_OPERATION',
  });
  expect(
    runCloudFailure('tap', new FakeRunCloudError(404, 'no session', 'active_session_not_found')),
  ).toMatchObject({
    code: 'COMMAND_FAILED',
    message: expect.stringMatching(/run\.cloud tap failed \(404\)/),
  });
  expect(runCloudFailure('tap', new RangeError('x must be from 0 to 1'))).toMatchObject({
    code: 'INVALID_ARGS',
  });
  const own = new AppError('INVALID_ARGS', 'mine');
  expect(runCloudFailure('tap', own)).toBe(own);
  const abort = new DOMException('stopped', 'AbortError');
  expect(runCloudFailure('tap', abort)).toBe(abort);
});

test('the key goes only to an https address, or to plain http on this machine', () => {
  expect(requireSecureApiUrl('https://api.run.cloud/')).toBe('https://api.run.cloud');
  expect(requireSecureApiUrl('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
  expect(() => requireSecureApiUrl('http://api.run.cloud')).toThrow(/https/);
  expect(() => requireSecureApiUrl('not a url')).toThrow(/not a URL/);
});
