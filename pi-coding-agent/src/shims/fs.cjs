/**
 * A read-only file system that holds only the files Pi reads from its own
 * package (`__PI_FILES__`, filled at build time). Missing paths raise ENOENT,
 * as they do in Node; writes raise EROFS.
 */
const files = new Map(Object.entries(__PI_FILES__));
const temporaryFiles = new Map();
const MAX_TEMP_BYTES = 16 * 1024 * 1024;
let temporaryBytes = 0;
const { EventEmitter } = require('events');

function fsError(code, syscall, path) {
  const error = new Error(`${code}: ${syscall} '${path}'`);
  error.code = code;
  error.syscall = syscall;
  error.path = path;
  return error;
}

function normalize(path) {
  return String(path instanceof URL ? path.pathname : path);
}

function isTemporaryPath(path) {
  return /^\/tmp\/pi-[^/]+$/.test(path);
}

function bytes(value) {
  if (typeof value === 'string') {
    return new TextEncoder().encode(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return Uint8Array.from(value);
}

function tempEntry(path) {
  const entry = temporaryFiles.get(path);
  if (entry) {
    return entry;
  }
  return undefined;
}

function allFiles() {
  return [...files.keys(), ...temporaryFiles.keys()];
}

function isDirectory(path) {
  const prefix = path.endsWith('/') ? path : `${path}/`;
  for (const file of allFiles()) {
    if (file.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function stats(path) {
  const temporary = tempEntry(path);
  const file = files.has(path) || Boolean(temporary);
  if (!file && !isDirectory(path)) {
    throw fsError('ENOENT', 'stat', path);
  }
  const size = temporary
    ? temporary.content.length
    : file
      ? files.get(path).length
      : 0;
  return {
    size,
    mtimeMs: 0,
    mtime: new Date(0),
    isFile: () => file,
    isDirectory: () => !file,
    isSymbolicLink: () => false
  };
}

function readFileSync(path, options) {
  path = normalize(path);
  const temporary = tempEntry(path);
  if (!files.has(path) && !temporary) {
    throw fsError(isDirectory(path) ? 'EISDIR' : 'ENOENT', 'open', path);
  }
  const content = temporary
    ? temporary.content
    : new TextEncoder().encode(files.get(path));
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? new TextDecoder().decode(content) : Uint8Array.from(content);
}

function readdirSync(path, options) {
  path = normalize(path);
  if (!isDirectory(path)) {
    throw fsError('ENOENT', 'scandir', path);
  }
  const prefix = path.endsWith('/') ? path : `${path}/`;
  const names = new Set();
  for (const file of allFiles()) {
    if (file.startsWith(prefix)) {
      names.add(file.slice(prefix.length).split('/')[0]);
    }
  }
  return [...names].map(name =>
    options?.withFileTypes
      ? { name, ...stats(prefix + name), parentPath: path, path }
      : name
  );
}

const sync = {
  existsSync: path =>
    files.has(normalize(path)) ||
    temporaryFiles.has(normalize(path)) ||
    isDirectory(normalize(path)),
  readFileSync,
  readdirSync,
  statSync: (path, options) => {
    try {
      return stats(normalize(path));
    } catch (error) {
      if (options?.throwIfNoEntry === false) {
        return undefined;
      }
      throw error;
    }
  },
  lstatSync: path => stats(normalize(path)),
  accessSync: path => void stats(normalize(path)),
  realpathSync: path => (stats(normalize(path)), normalize(path))
};
sync.realpathSync.native = sync.realpathSync;

// The bundle copies named imports when it loads, so each write function Pi imports
// must exist here, or the call fails with "is not a function" instead of EROFS.
for (const name of [
  'appendFileSync',
  'chmodSync',
  'copyFileSync',
  'mkdirSync',
  'mkdtempSync',
  'renameSync',
  'rmSync',
  'unlinkSync'
]) {
  sync[name] = path => {
    throw fsError('EROFS', name.replace(/Sync$/, ''), normalize(path));
  };
}

function writeTemporaryFile(path, data, options = {}) {
  path = normalize(path);
  if (!isTemporaryPath(path)) {
    throw fsError('EROFS', 'write', path);
  }
  const content = bytes(data);
  const previous = tempEntry(path);
  if ((options.flag ?? options.flags)?.includes('x') && (previous || files.has(path))) {
    throw fsError('EEXIST', 'open', path);
  }
  const nextBytes = temporaryBytes - (previous?.content.length ?? 0) + content.length;
  if (nextBytes > MAX_TEMP_BYTES) {
    throw fsError('ENOSPC', 'write', path);
  }
  temporaryFiles.set(path, { content });
  temporaryBytes = nextBytes;
}

function removeTemporaryFile(path, options = {}) {
  path = normalize(path);
  const entry = tempEntry(path);
  if (entry) {
    temporaryFiles.delete(path);
    temporaryBytes -= entry.content.length;
    return;
  }
  if (!options.force) {
    throw fsError('ENOENT', 'rm', path);
  }
}

function openTemporaryFile(path, flags = 'r') {
  path = normalize(path);
  if (flags !== 'r') {
    throw fsError('EROFS', 'open', path);
  }
  const entry = tempEntry(path);
  if (!entry) {
    throw fsError('ENOENT', 'open', path);
  }
  return Promise.resolve({
    stat: async () => ({ size: entry.content.length }),
    readFile: async () => Uint8Array.from(entry.content),
    read: async (buffer, offset, length, position) => {
      const source = entry.content.subarray(position, position + length);
      buffer.set(source, offset);
      return { bytesRead: source.length, buffer };
    },
    close: async () => {}
  });
}

class TemporaryWriteStream extends EventEmitter {
  constructor(path, options = {}) {
    super();
    this.path = normalize(path);
    this.options = options;
    this.chunks = [];
    this.size = 0;
    this.writable = true;
    this.destroyed = false;
    queueMicrotask(() => {
      if (!isTemporaryPath(this.path)) {
        this._fail(fsError('EROFS', 'open', this.path));
      } else if (
        this.options.flags?.includes('x') &&
        (temporaryFiles.has(this.path) || files.has(this.path))
      ) {
        this._fail(fsError('EEXIST', 'open', this.path));
      } else {
        this.opened = true;
        this.emit('open', 0);
      }
    });
  }

  write(value) {
    if (!this.writable || this.destroyed) {
      return false;
    }
    const chunk = bytes(value);
    if (temporaryBytes + this.size + chunk.length > MAX_TEMP_BYTES) {
      this._fail(fsError('ENOSPC', 'write', this.path));
      return false;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    return true;
  }

  end() {
    if (!this.writable || this.destroyed) {
      return;
    }
    this.writable = false;
    queueMicrotask(() => {
      if (this.destroyed) {
        return;
      }
      const content = new Uint8Array(this.size);
      let offset = 0;
      for (const chunk of this.chunks) {
        content.set(chunk, offset);
        offset += chunk.length;
      }
      try {
        writeTemporaryFile(this.path, content, this.options);
        this.emit('finish');
        this.destroyed = true;
        this.emit('close');
      } catch (error) {
        this._fail(error);
      }
    });
  }

  _fail(error) {
    if (this.destroyed) {
      return;
    }
    this.writable = false;
    this.destroyed = true;
    this.chunks = [];
    this.emit('error', error);
    this.emit('close');
  }
}

function createWriteStream(path, options) {
  return new TemporaryWriteStream(path, options);
}

const promises = Object.fromEntries(
  Object.entries(sync)
    .filter(([name]) => name !== 'existsSync')
    .map(([name, call]) => [
      name.replace(/Sync$/, ''),
      async (...args) => call(...args)
    ])
);
promises.writeFile = async (path, data, options) =>
  writeTemporaryFile(path, data, options);
promises.rm = async (path, options) => removeTemporaryFile(path, options);
promises.open = async (path, flags) => openTemporaryFile(path, flags);

const readOnly = {
  get(target, property) {
    if (property in target || typeof property === 'symbol') {
      return target[property];
    }
    return path => {
      throw fsError('EROFS', String(property), normalize(path));
    };
  }
};

module.exports = new Proxy(
  {
    ...sync,
    createWriteStream,
    writeFileSync: (path, data, options) =>
      writeTemporaryFile(path, data, options),
    promises: new Proxy(promises, readOnly),
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 }
  },
  readOnly
);
