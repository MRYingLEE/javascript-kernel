// Pi tunes Node's fetch dispatcher; the browser's fetch has none.
module.exports = { EnvHttpProxyAgent: class {}, setGlobalDispatcher() {} };
