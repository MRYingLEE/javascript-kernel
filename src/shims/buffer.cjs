// The buffer package lacks Node's `constants`, which Pi reads at load time.
const buffer = require('buffer/');

module.exports = {
  ...buffer,
  constants: { MAX_LENGTH: buffer.kMaxLength, MAX_STRING_LENGTH: 2 ** 29 - 24 }
};
