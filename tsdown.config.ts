import { defineConfig } from 'tsdown';

// One self-contained ESM file: agent-device's internal packages and @run-cloud/sdk (with the packages
// it depends on) are bundled, because `agent-device plugins add` installs the plugin with no
// dependencies and runs no install scripts.
export default defineConfig({
  entry: { 'agent-device': 'src/index.ts' },
  outDir: 'dist',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  minify: true,
  dts: false,
  hash: false,
  deps: {
    alwaysBundle: [
      /^@agent-device\//,
      /^@run-cloud\/sdk(\/|$)/,
      /^@opentelemetry\/api(\/|$)/,
      /^ws(\/|$)/,
      /^ignore(\/|$)/,
      /^tar(\/|$)/,
      /^minipass(\/|$)/,
      /^minizlib(\/|$)/,
      /^chownr(\/|$)/,
      /^yallist(\/|$)/,
      /^@isaacs\//,
    ],
    // ws loads these native speed-ups inside a try and works without them.
    neverBundle: ['bufferutil', 'utf-8-validate'],
  },
  inputOptions: {
    onLog(level, log, handler) {
      if (log.code === 'UNRESOLVED_IMPORT') throw new Error(log.message);
      handler(level, log);
    },
  },
});
