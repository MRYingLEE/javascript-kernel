module.exports = {
  URL: globalThis.URL,
  URLSearchParams: globalThis.URLSearchParams,
  fileURLToPath: url =>
    decodeURIComponent((typeof url === 'string' ? new URL(url) : url).pathname),
  pathToFileURL: path => new URL(`file://${encodeURI(path)}`)
};
