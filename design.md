# Design: Pi coding agent for the JavaScript kernel

## Summary

Publish `@jupyterlite/pi-coding-agent`: a browser build of Pi's
`@earendil-works/pi-coding-agent` SDK for notebook code in the JupyterLite
JavaScript kernel. It is a drop-in for the upstream package, not a new API:

- It re-exports the upstream public API unchanged, so code that works with
  the Pi SDK works here after swapping the import specifier. The one
  addition is `pi-ai`'s `InMemoryCredentialStore`, re-exported under its Pi
  name because a browser has no `auth.json` and coding-agent does not export
  it.
- Only `createAgentSession()` changes. When the caller omits an option, it
  fills that option with the in-memory service Pi uses in its own
  [full-control example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/sdk/12-full-control.ts),
  instead of a file-backed or Node-only default.
- It ships as one self-contained ESM file with Node built-ins shimmed, so the
  kernel can import it.

The package adds no wrapper classes, no `call()` API, no display helpers, and
no built-in tools of its own.

## Constraints

- **Pi's SDK targets Node.js/Bun.** The
  [SDK docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
  claim no browser support. The lower layers do: `pi-ai` documents browser
  usage, and `pi-agent-core` has no Node imports. Coding-agent itself imports
  `fs`, `os`, `child_process`, and similar modules. Running it in a browser
  needs bundler shims; see
  [Pi Lite's rspack config](../jupyter-ai-pi-lite/packages/pi-lite/webpack.config.js)
  and [shims](../jupyter-ai-pi-lite/packages/pi-lite/shims/).
- **The kernel resolves bare imports through a CDN.** A bare import such as
  `import … from '@jupyterlite/pi-coding-agent'` becomes
  `https://cdn.jsdelivr.net/npm/@jupyterlite/pi-coding-agent/+esm`
  ([`executor.ts`](../javascript-kernel/packages/javascript-kernel/src/executor.ts)).
  The CDN cannot apply our shims, so the published file must already include
  every dependency and declare no runtime `dependencies`.
- **The kernel runs code in a hidden iframe or a Web Worker.** Neither is a
  Node process, and the worker has no DOM
  ([kernel README](../javascript-kernel/README.md)). The bundle must not need
  DOM globals at import time.

## Package shape

```text
@jupyterlite/pi-coding-agent
  dist/index.js   self-contained ESM (pi-coding-agent + pi-ai + shims)
  dist/index.d.ts re-exported upstream types
  src/index.ts    export * from upstream; override createAgentSession;
                  re-export InMemoryCredentialStore from pi-ai
  src/shims/      Node built-in shims (subset of Pi Lite's)
```

- Mirror the upstream name, so the only change from the Pi docs is the
  import specifier.
- Pin the exact upstream version, as Pi's own packages pin each other. Pi Lite
  needs private `dist/` deep imports because it reproduces the CLI host. This
  package uses only public exports. If a public export cannot be bundled,
  shim the Node module it uses, not the Pi module.
- `src/index.ts` is the whole implementation surface: two re-exports and one
  function of roughly 30 lines.

## `createAgentSession()` defaults

The options and return shape are upstream's `CreateAgentSessionOptions` and
`{ session, ... }`. The package changes only defaults for omitted options:

| Option | Pi default | Package default |
|---|---|---|
| `cwd` | `process.cwd()` | `"/"` (a label for paths and session grouping; not a filesystem) |
| `agentDir` | `~/.pi/agent` | `"/.pi/agent"` (never read) |
| `modelRuntime` | `ModelRuntime.create()` with `auth.json`/`models.json` | `ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null })` (no credentials, so Pi reports that no models are available) |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` | `SettingsManager.inMemory()` |
| `sessionManager` | `SessionManager.create(cwd)` (files) | `SessionManager.inMemory(cwd)` |
| `resourceLoader` | `DefaultResourceLoader` (filesystem discovery) | the empty loader from Pi's full-control example; no system-prompt override, so Pi keeps its default |
| `noTools` | unset (`read`, `bash`, `edit`, `write`) | `"builtin"`, which keeps `customTools` |

Any option the caller supplies wins. The `noTools` default applies only when
the caller supplies neither `tools` nor `noTools`. A caller who opts back
into built-in tools gets Pi's own behavior, including failures caused by the
missing filesystem.

## Usage

```javascript
import {
  createAgentSession,
  defineTool,
  InMemoryCredentialStore,
  ModelRuntime
} from '@jupyterlite/pi-coding-agent';

const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null
});
await modelRuntime.setRuntimeApiKey('anthropic', apiKey);

const { session } = await createAgentSession({
  modelRuntime,
  customTools: [myTool]
});

const unsubscribe = session.subscribe(event => {
  if (
    event.type === 'message_update' &&
    event.assistantMessageEvent.type === 'text_delta'
  ) {
    // Optional live progress, for example console.log(event.assistantMessageEvent.delta).
  }
});

try {
  await session.prompt('Summarize this project');
  const text = session.getLastAssistantText();
  display({ 'text/markdown': text, 'text/plain': text });
} finally {
  unsubscribe();
  session.dispose();
}
```

Everything after `createAgentSession` is the upstream SDK and follows its
documented semantics:

- `prompt()` resolves after the run, including retries.
- `message_end` is authoritative.
- `agent_settled`, not `agent_end`, means Pi will not continue.
- `abort()` cancels the active run.
- `dispose()` releases the session.
- Repeated `prompt()` calls keep the conversation.

Set credentials before `createAgentSession()`, in the same order as Pi's
full-control example. The factory chooses the initial model only from
providers that already have credentials. Get the API key at run time, for
example from a kernel input prompt; never write it in notebook source.

## Output

The package does not map Pi messages to MIME bundles. A Pi
`AssistantMessage` contains only text, thinking, and tool-call content, so
the final answer is `getLastAssistantText()` rendered as Markdown, as shown
above. Images appear only in tool results
(`tool_execution_end.result.content`). A caller who wants them can pass the
`ImageContent` `data`/`mimeType` to `display()` from its `subscribe`
callback. Add a helper only after two real callers need one.

`display()` creates a new output each time it is called and cannot update
one. Do not call it once per text delta.

## Tools and trust

- The default `noTools: "builtin"` disables Pi's `read`, `bash`, `edit`, and
  `write`. Only the caller's `customTools` (Pi `ToolDefinition`s, usually
  built with `defineTool`) are available.
- A tool that changes state enforces its own approval inside `execute`. The
  package provides no approval policy.
- `cwd` is not a sandbox. A tool that touches a workspace resolves and checks
  paths itself.
- The empty resource loader loads no extensions, skills, prompt templates, or
  `AGENTS.md`. Pi skills only advertise a `SKILL.md` path, which the model
  then loads with a `read` tool, so skills wait until a read tool exists.
- Treat model and tool output as untrusted data. Render Markdown and plain
  text; do not display model-produced HTML or SVG.
- Provider calls go directly from the browser. Providers or models that
  reject browser CORS, and Node-only paths such as Bedrock and OAuth login
  ([pi-ai browser notes](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md#browser-usage)),
  must surface as `prompt()` errors.

## Implementation sequence

1. **Spike (blocking):** bundle the upstream public exports into one ESM file
   using the Pi Lite shims. In the iframe kernel, import it through the
   jsDelivr `+esm` URL, create a session with the defaults above, and complete
   one prompt against one provider. Record the bundle size.
2. Write `src/index.ts`: `export *` plus the `createAgentSession` override.
   Add a test that each omitted option receives its package default and that
   supplied options pass through unchanged.
3. Run the same smoke test in worker mode. Claim worker support only if it
   passes without DOM globals.
4. Add one notebook example: prompt, stream text through `subscribe`, `abort`,
   and one `defineTool` tool that asks for approval before acting.
5. Later, and only on demand: a host-backed `read` tool (which enables
   skills), persistent sessions, or a kernel display-update seam for live
   output.

## Status (2026-11-27)

Steps 1–3 are done against Pi 1.6.1.

- **Bundle:** `build.mjs` (esbuild) produces `dist/index.js`, 5.2 MB
  (1.25 MB gzipped), with no remaining static imports. A generated
  `THIRD-PARTY-LICENSES.txt` covers the 40 bundled packages.
- **Shims:** 15 small modules in `src/shims/`:
  - `fs` is a read-only virtual file system holding only Pi's
    `package.json`; writes raise `EROFS`.
  - `jiti`, `cross-spawn`, `proper-lockfile`, `undici`, and Pi's photon
    loader are stubbed.
  - The only Pi module replaced is `utils/photon.js`.
- **Tests:** `npm test` checks the option defaults and pass-through.
  `npm run test:browser` runs in headless Chrome, as a page and as a module
  worker, against a mocked Anthropic API. Both modes pass all seven checks:
  - only custom tools are active and only they are sent to the provider;
  - the tool round-trip completes;
  - context is kept across prompts;
  - `agent_settled` is emitted;
  - `abort()` ends a request that never answers;
  - missing credentials reject `prompt()`.
- **Known noise:** `pi-ai` checks for files with an `import()` the bundler
  cannot follow. In the browser that import fails inside a `try`/`catch`, and
  the browser logs one console error.
- **Not yet verified:** loading through jsDelivr's `+esm` endpoint, which
  needs a published version, and a real kernel session. If `+esm` rejects or
  rewrites the 5 MB file, import `@jupyterlite/pi-coding-agent/dist/index.js`;
  the kernel serves specifiers ending in `.js` as raw files.

## Acceptance criteria

- `import { createAgentSession } from '@jupyterlite/pi-coding-agent'` works in
  the iframe kernel with no other imports, subprocess, or server.
- The package's exports equal upstream's plus `InMemoryCredentialStore`.
  `createAgentSession` behaves like
  upstream whenever the caller supplies every option.
- With defaults: no file, `child_process`, or network access occurs except
  provider requests, and only `customTools` are active.
- Repeated prompts keep context, `abort()` stops active work, and
  `dispose()` releases the session.
- A missing API key, provider or CORS failure, or unsupported feature rejects
  `prompt()` or appears as Pi's error message. It never becomes empty output.
