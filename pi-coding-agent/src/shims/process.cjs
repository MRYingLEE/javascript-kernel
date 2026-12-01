/**
 * The parts of Node's `process` that Pi reads. `PI_OFFLINE` stops Pi's
 * startup network checks; provider requests still go out.
 */
const { EventEmitter } = require('events');

const proc = new EventEmitter();

Object.assign(proc, {
  env: {
    HOME: '/home/user',
    PI_PACKAGE_DIR: '/pi',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1'
  },
  platform: 'linux',
  arch: 'x64',
  pid: 1,
  version: 'v22.0.0',
  versions: {},
  features: {},
  getBuiltinModule: () => undefined,
  argv: [],
  execPath: '',
  cwd: () => '/',
  nextTick: (callback, ...args) => queueMicrotask(() => callback(...args)),
  emitWarning() {},
  stdout: { isTTY: false, write: () => true },
  stderr: { isTTY: false, write: () => true }
});

module.exports = proc;
