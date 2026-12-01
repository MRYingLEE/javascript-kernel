module.exports = {
  createRequire() {
    const load = id => {
      const error = new Error(`Cannot find module '${id}'`);
      error.code = 'MODULE_NOT_FOUND';
      throw error;
    };
    load.resolve = load;
    return load;
  }
};
