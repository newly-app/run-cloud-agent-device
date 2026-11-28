#!/bin/sh
# Builds, tests and packs @run-cloud/agent-device the way Callstack builds its own provider plugins
# (@agent-device/revyl, @agent-device/limrun): inside agent-device's repository, at the release named in
# AGENT_DEVICE_VERSION, where agent-device's internal packages resolve and get bundled into dist.
# AGENT_DEVICE_VERSION names a published agent-device version: a release such as 0.21.42 is built from
# its tag v0.21.42, and a 0.22 nightly such as 0.22.0-nightly-0-22.20261127.255 from the tag
# nightly-0.22/v0.22.0-nightly-0-22.20261127.255, which agent-device's release workflow puts on the exact
# 0.22 commit that nightly was built from. The package check then installs that same published version.
#
#   scripts/build.sh              the tarball lands in this folder: run-cloud-agent-device-<version>.tgz
#   WORK=/tmp/x scripts/build.sh  builds in that folder, new or empty (default: a new temporary one). Not inside
#                                 this repository, whose tsconfig.json would take over agent-device's.
#   RUN_CLOUD_SDK_PATH=../sdk scripts/build.sh
#                                 bundles that @run-cloud/sdk checkout (built first: npm run build) instead of
#                                 a release from npm in the range the devDependency in package.json
#                                 names (pnpm picks it; the build prints which). Without it, as in a clone of the public mirror
#                                 github.com/newly-app/run-cloud-agent-device, the build needs no monorepo.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
release=$(tr -d '[:space:]' < "$here/AGENT_DEVICE_VERSION")
if [ -n "${WORK:-}" ]; then
  case "$WORK" in /*) work=$WORK ;; *) work=$PWD/$WORK ;; esac
  case "$work/" in "$here"/*) echo "WORK must be outside $here" >&2; exit 1 ;; esac
  # Never deletes anything: a WORK that already holds files is refused.
  if [ -e "$work" ] && [ -n "$(ls -A "$work" 2>/dev/null)" ]; then
    echo "WORK=$work is not empty; name a new or empty directory." >&2
    exit 1
  fi
else
  work=$(mktemp -d "${TMPDIR:-/tmp}/runcloud-agent-device-build.XXXXXX")
fi
sdk=
if [ -n "${RUN_CLOUD_SDK_PATH:-}" ]; then
  sdk=$(cd "$RUN_CLOUD_SDK_PATH" && pwd)
  if [ ! -f "$sdk/dist/index.js" ]; then
    echo "RUN_CLOUD_SDK_PATH=$sdk has no dist/index.js; build the SDK first (npm install && npm run build)." >&2
    exit 1
  fi
fi
case "$release" in
  *-nightly-*-*.*)
    # 0.22.0-nightly-0-22.<date>.<n> is a nightly of the 0.22 line.
    line=$(printf '%s' "$release" | sed -n 's/^[0-9]*\.[0-9]*\.[0-9]*-nightly-\([0-9]*\)-\([0-9]*\)\..*$/\1.\2/p')
    tag="nightly-$line/v$release"
    ;;
  *) tag="v$release" ;;
esac
git clone --quiet --depth 1 --branch "$tag" https://github.com/callstack/agent-device.git "$work"
echo "Building against agent-device $release: $tag at $(git -C "$work" rev-parse HEAD)."
package="$work/packages/provider-runcloud"
mkdir -p "$package"
# README and LICENSE too, or pnpm pack falls back to agent-device's own LICENSE and ships no README.
cp -R "$here/src" "$here/test" "$here/package.json" "$here/tsconfig.json" "$here/tsdown.config.ts" "$here/README.md" "$here/LICENSE" "$package/"

cd "$work"
# The pnpm agent-device itself pins (package.json packageManager), on PATH, so the package check's own pnpm
# calls use it too.
pnpm_version=$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '')")
npm install --silent --no-audit --no-fund --prefix "$work/.tools" "pnpm@$pnpm_version"
PATH="$work/.tools/node_modules/.bin:$PATH"
export PATH
if [ -n "$sdk" ]; then
  # Link the local SDK for the install only; the manifest that gets packed keeps the release range.
  node -e '
    const fs = require("fs");
    const [file, sdk] = process.argv.slice(1);
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.devDependencies["@run-cloud/sdk"] = "link:" + sdk;
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  ' "$package/package.json" "$sdk"
fi
pnpm install --no-frozen-lockfile
cp "$here/package.json" "$package/package.json"
sdk_version=$(node -p "require('$package/node_modules/@run-cloud/sdk/package.json').version")
pnpm exec vitest run packages/provider-runcloud
pnpm exec tsc -b packages/provider-runcloud
# agent-device's own linter and formatter, with its rules.
pnpm exec oxlint packages/provider-runcloud --deny-warnings
node ./node_modules/oxfmt/bin/oxfmt --check packages/provider-runcloud/src
(cd "$package" && pnpm build)
# The license texts of the open-source packages the bundle carries besides agent-device's own.
node -e '
  const fs = require("fs");
  const path = require("path");
  const [pkg, out] = process.argv.slice(1);
  const names = ["@run-cloud/sdk", "ws", "ignore", "@opentelemetry/api", "tar", "minipass", "minizlib", "chownr", "yallist", "@isaacs/fs-minipass"];
  const sdk = fs.realpathSync(path.join(pkg, "node_modules/@run-cloud/sdk"));
  const find = (name) => {
    if (name === "@run-cloud/sdk") return sdk;
    for (let dir = sdk; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, "node_modules", name);
      if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
      if (dir === path.dirname(dir)) return undefined;
    }
  };
  const sections = [];
  for (const name of names) {
    const dir = find(name);
    if (!dir) continue;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const file = fs.readdirSync(dir).find((entry) => /^licen[cs]e/i.test(entry));
    const text = file ? fs.readFileSync(path.join(dir, file), "utf8").trim() : `License: ${manifest.license}`;
    sections.push(`## ${name}@${manifest.version} (${manifest.license})\n\n${text}`);
  }
  fs.writeFileSync(out, "# Third-party licenses\n\nOpen-source packages bundled into dist/agent-device.mjs besides agent-device (see LICENSE).\n\n" + sections.join("\n\n") + "\n");
' "$package" "$package/THIRD-PARTY-LICENSES.md"
# Every import left in dist must be a Node built-in: the plugin installs with no dependencies.
node -e '
  const fs = require("fs");
  const path = require("path");
  const builtins = new Set(require("module").builtinModules);
  // Optional peers the SDK and ws load only when present: Remotion rendering and ws native speed-ups.
  const optional = new Set(["bufferutil", "utf-8-validate", "@remotion/renderer"]);
  const dir = process.argv[1];
  const missing = new Set();
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".mjs"))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const match of source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["\x27]([^"\x27]+)["\x27]/g)) {
      const spec = match[1];
      if (spec.startsWith(".") || spec.startsWith("node:") || builtins.has(spec) || optional.has(spec)) continue;
      missing.add(spec);
    }
  }
  if (missing.size) {
    console.error("dist imports packages it does not bundle: " + [...missing].join(", "));
    process.exit(1);
  }
' "$package/dist"
# The published agent-device of this release installs the packed plugin into an empty plugin home and
# connects through it to a stand-in run.cloud API.
# The daemon refuses a state directory under a group- or world-writable ancestor such as Linux's /tmp,
# so the check's scratch space is a private directory in $HOME.
# agent-device 0.22 creates the state directory with the process umask and then refuses a group-writable
# one for its cloud connection record (cloud_credential_store_unsafe), so a runner with umask 002 needs 022.
umask 022
check_tmp=$(mktemp -d "$HOME/.runcloud-agent-device-check.XXXXXX")
chmod 700 "$check_tmp"
TMPDIR=$check_tmp AGENT_DEVICE_CORE_SPEC="agent-device@$release" \
  node "$here/scripts/check-provider-plugin.mjs" "$package" || { rm -rf "$check_tmp"; exit 1; }
rm -rf "$check_tmp"
version=$(node -p "require('$package/package.json').version")
(cd "$package" && pnpm pack --out "$here/run-cloud-agent-device-$version.tgz")
echo "Packed $here/run-cloud-agent-device-$version.tgz, built against agent-device $release and @run-cloud/sdk $sdk_version."
