/**
 * Bundle Pi's SDK and its dependencies into one browser ESM file, with the
 * Node built-ins and Node-only packages mapped to src/shims.
 */
import * as esbuild from 'esbuild';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const shim = name => join(root, 'src/shims', name);

// The exports map hides package.json, so walk up from the entry point.
const piDir = join(
  dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),
  '..'
);

const BUILTINS = {
  buffer: shim('buffer.cjs'),
  crypto: shim('crypto.cjs'),
  events: require.resolve('events/'),
  fs: shim('fs.cjs'),
  'fs/promises': shim('fs-promises.cjs'),
  module: shim('module.cjs'),
  os: shim('os.cjs'),
  path: shim('path.cjs'),
  perf_hooks: shim('perf-hooks.cjs'),
  process: shim('process.cjs'),
  url: shim('url.cjs'),
  util: shim('util.cjs')
};

/** Node-only packages, including their subpaths (`jiti/static`). */
const PACKAGES = {
  undici: shim('undici.cjs'),
  jiti: shim('empty.cjs'),
  'cross-spawn': shim('empty.cjs'),
  'proper-lockfile': shim('empty.cjs')
};

const PI_MODULES = {
  [join(piDir, 'dist/utils/photon.js')]: shim('photon.js')
};

/** The only files Pi reads from its package: its name and version. */
function piFiles() {
  const { name, version, piConfig } = JSON.parse(
    readFileSync(join(piDir, 'package.json'), 'utf8')
  );
  return {
    '/pi/package.json': JSON.stringify({ name, version, piConfig })
  };
}

const browserShims = {
  name: 'browser-shims',
  setup(build) {
    const nodeNames = new Set(builtinModules);
    build.onResolve({ filter: /.*/ }, args => {
      const bare = args.path.replace(/^node:/, '');
      if (bare in BUILTINS) {
        return { path: BUILTINS[bare] };
      }
      const pkg = args.path.match(/^(@[^/]+\/)?[^/]+/)?.[0];
      if (pkg in PACKAGES) {
        return { path: PACKAGES[pkg] };
      }
      if (nodeNames.has(bare) || args.path.startsWith('node:')) {
        return { path: shim('empty.cjs') };
      }
      return undefined;
    });
    build.onLoad({ filter: /\.js$/ }, async args =>
      args.path in PI_MODULES
        ? { contents: readFileSync(PI_MODULES[args.path], 'utf8') }
        : undefined
    );
  }
};

const result = await esbuild.build({
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(root, 'dist/index.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: !process.argv.includes('--dev'),
  sourcemap: false,
  legalComments: 'none',
  metafile: true,
  inject: [shim('globals.js')],
  define: {
    'import.meta.url': JSON.stringify('file:///pi/dist/index.js'),
    __PI_FILES__: JSON.stringify(piFiles()),
    global: 'globalThis'
  },
  plugins: [browserShims],
  logLevel: 'warning'
});

const output = Object.values(result.metafile.outputs).find(
  output => output.entryPoint
);

/** License files of the repositories whose npm packages ship none. */
const VENDORED_LICENSES = [
  [/^@earendil-works\//, 'licenses/pi.txt'],
  [/^standardwebhooks$/, 'licenses/standardwebhooks.txt']
];

/** The license of each package with code in the bundle. */
function thirdPartyLicenses() {
  const packageDirs = new Set();
  for (const input of Object.keys(output.inputs)) {
    const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) {
      packageDirs.add(join(root, match[1]));
    }
  }
  return [...packageDirs]
    .sort()
    .map(dir => {
      const { name, version, license } = JSON.parse(
        readFileSync(join(dir, 'package.json'), 'utf8')
      );
      const file = existsSync(dir)
        ? readdirSync(dir).find(file => /^(licen[cs]e|copying)/i.test(file))
        : undefined;
      const vendored = VENDORED_LICENSES.find(([pattern]) => pattern.test(name));
      const path = file ? join(dir, file) : vendored && join(root, vendored[1]);
      if (!path) {
        throw new Error(`No license text for ${name}; add it to VENDORED_LICENSES`);
      }
      const text = readFileSync(path, 'utf8').trim();
      return `${name}@${version} (${license})\n\n${text}\n`;
    })
    .join(`\n${'-'.repeat(72)}\n\n`);
}

writeFileSync(join(root, 'dist/THIRD-PARTY-LICENSES.txt'), thirdPartyLicenses());

const bytes = output.bytes;
console.log(`dist/index.js: ${(bytes / 1024 / 1024).toFixed(2)} MB`);
