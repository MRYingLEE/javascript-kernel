/**
 * A read-only file system that holds only the files Pi reads from its own
 * package (`__PI_FILES__`, filled at build time). Missing paths raise ENOENT,
 * as they do in Node; writes raise EROFS.
 */
const files = new Map(Object.entries(__PI_FILES__));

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

function isDirectory(path) {
  const prefix = path.endsWith('/') ? path : `${path}/`;
  for (const file of files.keys()) {
    if (file.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function stats(path) {
  const file = files.has(path);
  if (!file && !isDirectory(path)) {
    throw fsError('ENOENT', 'stat', path);
  }
  const size = file ? files.get(path).length : 0;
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
  if (!files.has(path)) {
    throw fsError(isDirectory(path) ? 'EISDIR' : 'ENOENT', 'open', path);
  }
  const content = files.get(path);
  const encoding = typeof options === 'string' ? options : options?.encoding;
  return encoding ? content : new TextEncoder().encode(content);
}

function readdirSync(path, options) {
  path = normalize(path);
  if (!isDirectory(path)) {
    throw fsError('ENOENT', 'scandir', path);
  }
  const prefix = path.endsWith('/') ? path : `${path}/`;
  const names = new Set();
  for (const file of files.keys()) {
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
  existsSync: path => files.has(normalize(path)) || isDirectory(normalize(path)),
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

const promises = Object.fromEntries(
  Object.entries(sync)
    .filter(([name]) => name !== 'existsSync')
    .map(([name, call]) => [
      name.replace(/Sync$/, ''),
      async (...args) => call(...args)
    ])
);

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
    promises: new Proxy(promises, readOnly),
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 }
  },
  readOnly
);
