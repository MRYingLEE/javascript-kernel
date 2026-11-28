# Design: Pi coding agent for the JavaScript kernel

## Summary

Publish `@jupyterlite/pi-coding-agent`: a browser build of Pi's
`@earendil-works/pi-coding-agent` SDK for notebook code in the JupyterLite
JavaScript kernel. It is a drop-in for the upstream package, not a new API:

- It re-exports the upstream public API unchanged, so code that works with
  the Pi SDK works here after swapping the import specifier. The one
  addition of `pi-ai`'s `InMemoryCredentialStore`, re-exported under its Pi
  name because a browser has no `auth.json` and coding-agent does not export
  it. `createJupyterTools()` is another opt-in addition that adapts Pi's
  built-in tool definitions to the JavaScript kernel host.
- Among upstream exports, only `createAgentSession()` changes. When the
  caller omits an option, it fills that option with the in-memory service Pi
  uses in its own
  [full-control example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/sdk/12-full-control.ts),
  instead of a file-backed or Node-only default.
- It ships as one self-contained ESM file with Node built-ins shimmed, so the
  kernel can import it.

The package adds no wrapper classes, no `call()` API, or display helpers. Its
tool factory adapts Pi's existing built-in definitions rather than
reimplementing them.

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
                  re-export InMemoryCredentialStore and createJupyterTools
  src/jupyter-tools.ts  adapt Pi's tools to the kernel host-call seam
  src/shims/      Node built-in shims (subset of Pi Lite's)
```

- Mirror the upstream name, so the only change from the Pi docs is the
  import specifier.
- Pin the exact upstream version, as Pi's own packages pin each other. Pi Lite
  needs private `dist/` deep imports because it reproduces the CLI host. This
  package uses only public exports. If a public export cannot be bundled,
  shim the Node module it uses, not the Pi module.
- `src/index.ts` is the public entrypoint; the session defaults and Jupyter
  tool adapters live behind their respective factory functions.

## `createAgentSession()` defaults

The options and return shape are upstream's `CreateAgentSessionOptions` and
`{ session, ... }`. The package changes only defaults for omitted options:

| Option            | Pi default                                             | Package default                                                                                                                                      |
| ----------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cwd`             | `process.cwd()`                                        | `"/"` (a label for paths and session grouping; not a filesystem)                                                                                     |
| `agentDir`        | `~/.pi/agent`                                          | `"/.pi/agent"` (never read)                                                                                                                          |
| `modelRuntime`    | `ModelRuntime.create()` with `auth.json`/`models.json` | `ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null })` (no credentials, so Pi reports that no models are available) |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)`                | `SettingsManager.inMemory()`                                                                                                                         |
| `sessionManager`  | `SessionManager.create(cwd)` (files)                   | `SessionManager.inMemory(cwd)`                                                                                                                       |
| `resourceLoader`  | `DefaultResourceLoader` (filesystem discovery)         | the empty loader from Pi's full-control example; no system-prompt override, so Pi keeps its default                                                  |
| `noTools`         | unset (`read`, `bash`, `edit`, `write`)                | `"builtin"`, which keeps `customTools`                                                                                                               |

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
  ModelRuntime,
} from "@jupyterlite/pi-coding-agent";

const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
});
await modelRuntime.setRuntimeApiKey("anthropic", apiKey);

const { session } = await createAgentSession({
  modelRuntime,
  customTools: [myTool],
});

const unsubscribe = session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    // Optional live progress, for example console.log(event.assistantMessageEvent.delta).
  }
});

try {
  await session.prompt("Summarize this project");
  const text = session.getLastAssistantText();
  display({ _toMime: () => ({ "text/markdown": text, "text/plain": text }) });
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
example through the JupyterLab host's password dialog; never write it in
notebook source.

## Output

The package does not map Pi messages to MIME bundles. A Pi
`AssistantMessage` contains only text, thinking, and tool-call content, so
the final answer is `getLastAssistantText()` rendered as Markdown, as shown
above. Images appear only in tool results
(`tool_execution_end.result.content`). A caller who wants them can pass the
`ImageContent` `data`/`mimeType` to `display()` from its `subscribe`
callback. When the optional Jupyter command tools are enabled, their
`tool_execution_end.result.details.mimeBundles` contain the full Jupyter
outputs; a caller can pass those bundles to `display({ _toMime: () => bundle })`
as well. Passing a MIME bundle as an ordinary object to `display()` renders it
as JSON.

`display()` creates a new output each time it is called and cannot update
one. Do not call it once per text delta.

## Tools and trust

- The default `noTools: "builtin"` disables Pi's `read`, `bash`, `edit`, and
  `write`. Only the caller's `customTools` (Pi `ToolDefinition`s, usually
  built with `defineTool`) are available unless the caller explicitly opts in
  to other tools.
- `createJupyterTools()` supplies Pi-compatible `read`, `write`, `edit`, `ls`,
  `find`, `grep`, and `bash` tools. Pass its result as `customTools` to use
  them. Set `includeShell: false` to omit `bash`.
- `includeJupyterCommands: true` adds `discover_commands` and
  `execute_command`. They use the `jupyter-ai-command-tools` host bridge that
  the JavaScript kernel extension registers
  ([README](../javascript-kernel/README.md#jupyterlab-command-host)), and the
  `jupyterlab_ai_commands` extension for the `jupyterlab-ai-commands:*`
  commands. The host asks before executing each command.
- These tools require the JavaScript kernel host-tools extension. Its host-call
  handler accesses Jupyter Contents under `/drive`; relative paths and paths
  outside `/drive` are normalized into that workspace, and attempts to escape
  it are rejected. The Pi credential path is not exposed.
- The host asks for approval before each file write/edit and shell command.
  Shell execution uses JupyterLite's cockle terminal and is unavailable if its
  terminal commands are not registered. Reads and searches do not require
  approval.
- `cwd` is not a sandbox. The host enforces workspace confinement independently
  of the Pi tool wrappers.
- Pi's bundled filesystem remains read-only except for bounded temporary
  output files under `/tmp/pi-*`. The empty resource loader discovers no
  extensions, skills, prompt templates, or `AGENTS.md`; host-backed `read`
  only makes files available when Pi already knows their paths.
- Treat model and tool output as untrusted data. The package returns Markdown
  and plain text. The example notebook also displays `text/html` and
  `image/svg+xml` bundles inline, which is accepted as technical debt; see
  [Technical debt](#technical-debt).
- Provider calls go directly from the browser. Providers or models that
  reject browser CORS, and Node-only paths such as Bedrock and OAuth login
  ([pi-ai browser notes](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md#browser-usage)),
  must surface as `prompt()` errors.

## Host integration seam

The JavaScript kernel exposes `JupyterKernelHost.call(hostId, method, args,
signal)` inside iframe and worker runtimes. Startup extensions register
handlers on the kernel host; the JavaScript kernel extension implements the
`jupyter-host` handler with Jupyter Contents and JupyterLite terminal
commands. The same extension also implements the `jupyter-ai-command-tools`
handler for JupyterLab command discovery and approval-gated execution. The Pi
package depends only on this narrow host-call interface, so
its tool definitions stay portable and approval/path policy stays in the
JupyterLab host adapter. The same host provides a password dialog for
credential entry; the value is returned to the kernel without being logged or
persisted.

## Technical debt

- **Model-generated HTML is not sandboxed.** The example notebook's output
  filter (`displayableMimeTypes` in
  [the notebook](examples/pi-agent-tools-manual-test.ipynb))
  includes `text/html`, so the chart example from
  [jupyter-ai-pi-lite](https://github.com/jupyter-ai-contrib/jupyter-ai-pi-lite/blob/main/docs/screenshot.png)
  renders inline. Inline HTML is inserted into the notebook page without a
  sandbox, so any script in it runs with the notebook origin's privileges.
  That includes calling `JupyterKernelHost.call` and the Jupyter REST API.
  File and command actions still go through the host's approval dialogs, but
  a prompt-injected model could use the page to trigger dialogs or read data
  from the origin.
- **Planned fix:** render HTML in a sandboxed `iframe` without
  `allow-same-origin`, or remove `text/html` from `displayableMimeTypes`.
  Until then, use the notebook only with trusted models and data.

## Status (2026-11-27)

The package and host-backed tools are implemented against Pi 1.6.1.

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
- **Host tools:** `createJupyterTools()` adapts Pi's built-in tool definitions
  to the JavaScript kernel host-call seam. It provides file read/write/edit,
  listing, find, grep, and optional cockle-backed bash. The JupyterLab
  extension confines paths to `/drive` and prompts before writes and shell
  execution.
- **Filesystem:** ordinary writes still raise `EROFS`; Pi temporary output
  files under `/tmp/pi-*` are supported up to 16 MiB for the bash output
  accumulator.
- **Validation:** package build, unit tests, browser smoke tests, kernel tests,
  the extension TypeScript build, and the JupyterLab extension bundle pass.
  The labextension bundle was built with `jupyter-builder` 1.3.1 in an
  isolated Python environment.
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
