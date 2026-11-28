// The fixture Callstack's package check (scripts/check-provider-plugin.mjs) connects through: a
// stand-in run.cloud API that refuses the key once, then answers the session list.
export const provider = 'runcloud';
export const args = ['--platform', 'ios', '--device', 'ipad'];
export function environment(endpoint) {
  return { RUN_CLOUD_API_KEY: 'rc_test_package_check', RUN_CLOUD_API_URL: endpoint };
}
export function respond(url, rejectCredentials) {
  if (!url.startsWith('/run-cloud/ios'))
    return { status: 404, body: { error: 'No route.', code: 'not_found' } };
  return rejectCredentials
    ? { status: 401, body: { error: 'Invalid API key.', code: 'unauthorized' } }
    : { body: [] };
}
