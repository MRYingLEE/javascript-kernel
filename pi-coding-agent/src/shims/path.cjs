// path-browserify has no win32; Pi builds Windows paths at load time only.
const posix = require('path-browserify');

module.exports = { ...posix, posix, win32: posix };
