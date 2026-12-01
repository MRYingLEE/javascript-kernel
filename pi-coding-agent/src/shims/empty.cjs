/**
 * A Node module that Pi imports but never calls with the package defaults.
 * Every export throws when called.
 */
module.exports = new Proxy(
  {},
  {
    get(target, property) {
      if (property === '__esModule') {
        return false;
      }
      return function unsupported() {
        throw new Error(`${String(property)} is not available in the browser`);
      };
    }
  }
);
