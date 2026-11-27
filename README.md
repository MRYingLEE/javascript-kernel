# @jupyterlite/pi-coding-agent

The [Pi coding agent SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
in the browser, for the JupyterLite JavaScript kernel in iframe and Web
Worker modes.

This package is upstream `@earendil-works/pi-coding-agent` bundled into a
single ESM file, with one addition and one change:

- **Addition:** it also exports `InMemoryCredentialStore` from `pi-ai`,
  because a browser has no `auth.json` file to read credentials from.
- **Change:** `createAgentSession()` gives in-memory defaults to any options
  you leave out, and disables Pi's filesystem and shell tools.

See [design.md](design.md) for the rationale.

## Usage

```javascript
import {
  createAgentSession,
  defineTool,
  InMemoryCredentialStore,
  ModelRuntime
} from '@jupyterlite/pi-coding-agent';

// Set credentials first: Pi picks the initial model from providers with a key.
const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null
});
await modelRuntime.setRuntimeApiKey('anthropic', apiKey);

const { session } = await createAgentSession({ modelRuntime });
try {
  await session.prompt('Explain closures in one paragraph');
  const text = session.getLastAssistantText();
  display({ 'text/markdown': text, 'text/plain': text });
} finally {
  session.dispose();
}
```

Get the key at run time, and never write it in notebook source. Everything
after `createAgentSession()` is the upstream SDK: `subscribe()`, `abort()`,
`steer()`, `followUp()`, and so on.

## Defaults

When an option is omitted, `createAgentSession()` uses:

| Option | Default |
|---|---|
| `cwd` | `"/"` |
| `agentDir` | `"/.pi/agent"` |
| `modelRuntime` | `ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null })` |
| `settingsManager` | `SettingsManager.inMemory()` |
| `sessionManager` | `SessionManager.inMemory(cwd)` |
| `resourceLoader` | No extensions, skills, prompt templates, or context files; Pi's default system prompt |
| `noTools` | `"builtin"`, unless `tools` or `noTools` is given |

Only the tools you pass in `customTools` are active, usually built with
`defineTool`. A tool that changes state must ask for approval itself.

## Limitations

- **Filesystem:** the file system is read-only and contains only Pi's
  `package.json`. Pi's `read`, `bash`, `edit`, and `write` tools,
  file-based extensions, and skills do not work.
- **Images:** they are passed through without resizing, because Pi's image
  library needs Node.
- **Providers:** the provider must accept browser requests (CORS). Bedrock
  and OAuth login need Node.

## Development

```bash
npm install
npm run build          # dist/index.js, dist/index.d.ts, dist/THIRD-PARTY-LICENSES.txt
npm test               # option defaults (Node)
npm run test:browser   # headless Chrome, page and worker, mocked Anthropic API
```

`build.mjs` maps Node built-ins and Node-only packages to `src/shims`. When
you update Pi, change both pinned versions, rebuild, and run both test
suites. A failure while the module loads usually means a new Node API needs
a shim.
