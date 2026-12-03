# @jupyterlite/pi-coding-agent

The [Pi coding agent SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
in the browser, for the JupyterLite JavaScript kernel in iframe and Web
Worker modes.

This package is upstream `@earendil-works/pi-coding-agent` bundled into a
single ESM file, with two additions and one behavior change:

- **Additions:** it exports `InMemoryCredentialStore` from `pi-ai`, because a
  browser has no `auth.json` file to read credentials from, and
  `createJupyterTools()` for host-backed Jupyter tools.
- **Change:** `createAgentSession()` gives in-memory defaults to any options
  you leave out, and disables Pi's filesystem and shell tools.

The design rationale, upstream SDK research, and future improvement notes are
included in this README.

## Design and compatibility

This package is a browser build of
`@earendil-works/pi-coding-agent` for notebook code running in the JupyterLite
JavaScript kernel. Its goal is to preserve the upstream SDK API, not introduce
a second agent API:

- Upstream exports are re-exported, with `InMemoryCredentialStore` added from
  `pi-ai` because the coding-agent package does not export it and browsers do
  not have Pi's `auth.json`.
- `createAgentSession()` is the only upstream export whose behavior changes:
  omitted options receive in-memory, browser-compatible defaults. Explicit
  caller options take precedence.
- `createJupyterTools()` adapts Pi's built-in tool definitions to the
  JavaScript kernel host-call interface. It does not reimplement Pi's tools.
- The package is bundled as a self-contained ESM file because the kernel
  resolves bare imports through a CDN, which cannot apply this package's Node
  shims. The iframe and worker runtimes are not Node processes; workers also
  have no DOM at import time.

The design follows Pi's full-control SDK example: explicit model runtime,
in-memory settings and session managers, and an empty resource loader unless
the caller opts into workspace context. This avoids file-backed defaults and
filesystem discovery that do not apply to the kernel. `cwd` is a path label
and session-grouping value, not a security boundary; the host independently
confines workspace operations.

### Upstream SDK behavior

The package targets Pi coding-agent 1.7.0. Pi's SDK documentation describes a
Node.js or Bun process rather than browser support. The lower-level `pi-ai`
package documents browser use, while coding-agent imports Node APIs; this
package bundles it with shims. Bedrock and OAuth login remain Node-only, and
providers must permit browser requests through CORS.

The SDK is the package's sole Pi interface. RPC and JSON modes are not used:
they require a child process and JSONL or one-shot process I/O, whereas the
kernel can call the SDK directly in-process. SDK session events include
cumulative message snapshots; JSON/RPC wire events have different shapes and
lifecycles.

Relevant SDK semantics:

- `createAgentSession()` returns `{ session, ... }`; the session owns its
  conversation, model, tools, queue, compaction, and extension runtime.
- `prompt()` resolves after the run, including retries. `message_end` is
  authoritative; `agent_settled`, not `agent_end`, indicates Pi will not
  continue. `abort()` cancels active work, and `dispose()` releases the
  session.
- Repeated prompts on a session retain conversation context. The session
  manager, not direct mutation of internal agent state, is authoritative for
  session context. Replacing the active session through
  `AgentSessionRuntime` recreates services, so callers should subscribe again.
- `noTools` accepts `"all"` or `"builtin"`; `"builtin"` disables Pi's
  built-in `read`, `bash`, `edit`, and `write` tools while preserving
  `customTools`.
- `AssistantMessage.content` contains text, thinking, and tool calls.
  `ImageContent` can appear in user messages and tool results, not assistant
  message content. Tool-specific data is carried in result details.
- Pi extensions run with full OS permissions in Node environments. This
  package does not load extensions by default; enabling workspace context
  does not execute project code.

### Workspace trust boundary

The opt-in resource loader and host-backed tools intentionally keep
authorization in the JupyterLab host:

- The notebook can choose to request context, but its `cwd` or a boolean in
  notebook code is not authorization. The host validates each path and
  operation independently.
- Context files are explicitly selected, bounded, and approved by the host;
  no recursive workspace scan or filesystem mirroring takes place. The
  credential file is excluded. Reloading context goes through the host again.
- Loaded project text is untrusted input. It can guide the model but cannot
  override path checks, tool approval, or host policy.
- File reads and searches do not require approval, while writes, shell
  commands, context loads, and Jupyter command execution use host approval
  (see [Defaults](#defaults) and [Limitations](#limitations)). Keep approval
  dialogs and host-side path checks even if the kernel-side helper validates
  inputs too.

## Acceptance criteria

- `import { createAgentSession } from '@jupyterlite/pi-coding-agent'` works
  in the iframe kernel without a subprocess or server.
- Exports match upstream plus `InMemoryCredentialStore` and the documented
  Jupyter helpers; `createAgentSession()` preserves upstream behavior when
  callers supply the options.
- Defaults do not access the filesystem or spawn processes; only provider
  requests are made, and only caller-provided custom tools are active.
- Repeated prompts retain context, `abort()` stops active work, and
  `dispose()` releases the session.
- Missing credentials, provider/CORS failures, and unsupported features
  surface as prompt errors or Pi error messages, never as success-shaped
  empty output.
- Workspace context is opt-in. The host rejects paths outside the selected
  `/drive` root, traversal, credential-file access, and over-limit requests,
  even if a notebook bypasses helper validation.
- Context cancellation and denied access are visible, and no extension code,
  package installation, or filesystem mirroring is performed.
- Build, unit tests, browser tests, and the manual JupyterLite scenario pass.

## Future directions

The current opt-in context loader is the first workspace-aware improvement.
Potential follow-ups should remain independent and opt-in:

- **Workspace skills:** Prototype explicit skill-directory selection,
  directory enumeration, and frontmatter validation. Show the selected
  `SKILL.md` resources before including them, and make approved skill files
  readable through the existing host-backed `read` tool. Do not enable broad
  `.pi/` or `.agents/` discovery or execute extension code.
- **Restart-safe sessions:** If persistence is added, design it separately
  from workspace context. Prefer an opt-in origin-scoped store with explicit
  list, resume, delete, and export controls; do not persist credentials or
  silently write transcripts beside notebooks. Transcripts may contain
  prompts, code, tool output, and personal data, so size limits, migration,
  and recovery diagnostics are required.
- **Image resizing:** A browser-compatible implementation may reduce large
  image requests. It must work in both iframe and worker modes, preserve
  supported formats and orientation where possible, and report failures.
- **Onboarding helpers:** Keep credential entry in the host password dialog.
  Add higher-level setup or display helpers only if real usage demonstrates
  repeated boilerplate; preserve the upstream-compatible session API.

The kernel adaptation should continue to use the existing host-call seam,
avoid copying Pi Lite's JupyterLab-only host services or drive mirror, and
keep `/drive` confinement and approval policy in the host. Any new resource
feature should be opt-in, inspectable, bounded, abortable, and covered by
host-side validation as well as browser and manual JupyterLite tests.

## Defaults

When an option is omitted, `createAgentSession()` uses:

| Option            | Default                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------- |
| `cwd`             | `"/"`                                                                                   |
| `agentDir`        | `"/.pi/agent"`                                                                          |
| `modelRuntime`    | `ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null })` |
| `settingsManager` | `SettingsManager.inMemory()`                                                            |
| `sessionManager`  | `SessionManager.inMemory(cwd)`                                                          |
| `resourceLoader`  | No extensions, skills, prompt templates, or context files; Pi's default system prompt   |
| `noTools`         | `"builtin"`, unless `tools` or `noTools` is given                                       |

Pi's built-in `read`, `write`, `edit`, `ls`, `find`, `grep`, and `bash` tool
definitions are available through `createJupyterTools()`. File tools use the
JupyterLab file browser, and `bash` uses JupyterLite's cockle shell when
available. Writes and shell commands ask for approval in the JupyterLab host.
`grep` uses JavaScript regular expressions instead of ripgrep, keeps Pi's
output format, and skips `.git`, `node_modules`, `__pycache__`,
`.ipynb_checkpoints`, binary files, and files over 1 MiB. `find` and `grep`
walk at most 20,000 entries; `grep` reports when it stops early.
Pass `createJupyterTools({ includeShell: false })` to omit the shell tool.
To discover and run JupyterLab commands, opt in to
`createJupyterTools({ includeJupyterCommands: true })`. This requires the Pi
`jupyter-ai-command-tools` host bridge from the JavaScript kernel extension and
the `jupyterlab_ai_commands` extension to be installed in the host.
Command execution asks for approval. Command results retain their MIME bundles
in `tool_execution_end.result.details.mimeBundles`; image results are also
available as `ImageContent` in `result.content`.

The JavaScript kernel host-tools extension must be enabled for these tools.
Only pass `createJupyterTools()` when running inside that JavaScript kernel;
Node and other browser runtimes have no JupyterLab file or shell host.
Additional tools can be passed alongside these in `customTools`.

## Workspace context

`createJupyterResourceLoader()` is an opt-in alternative to the default
resource loader. It loads an explicit list of project guidance files, such as
`AGENTS.md`, from a workspace under `/drive`:

```javascript
import {
  createAgentSession,
  createJupyterResourceLoader,
  createJupyterTools,
} from "@jupyterlite/pi-coding-agent";

const cwd = "/drive/projects/demo";
const resourceLoader = await createJupyterResourceLoader({
  cwd,
  contextFiles: ["AGENTS.md", "README.md"],
});
const { session } = await createAgentSession({
  cwd,
  resourceLoader,
  customTools: createJupyterTools({ cwd }),
});
```

- Context files are relative to `cwd`, or absolute paths under `cwd`. Paths
  outside `cwd`, `..` traversal, and the Pi credential file are rejected. The
  loader never scans `/drive` for files.
- Each load makes one `jupyter-host` call, `workspace.context.load`, which asks
  the user to allow reading the listed files. Declining or cancelling fails the
  load, and no context files are loaded. Every `session.reload()` loads the
  files again through the host, which asks again; a failed reload clears the
  previously loaded context.
- Pass the loader to `createAgentSession()`. Pi's
  `createAgentSessionServices()` always builds its own file-based loader, so
  it cannot use this one.
- The host enforces these limits: at most 10 files, only `.md`, `.markdown`, and
  `.txt` files, 64 KiB per file, and 256 KiB in total. Files that fail the
  per-file checks are skipped. Each skip is reported in
  `resourceLoader.diagnostics`.
- Loaded files are untrusted project text. They cannot override host approval,
  tool approval, or path limits.
- The JavaScript kernel host-tools extension must implement
  `workspace.context.load`. An older host rejects the load with
  `Unsupported Jupyter host method`.

## Limitations

- **Filesystem:** Pi's Node filesystem shim contains Pi's package files and
  bounded temporary output files. The Jupyter tools access files under the
  JupyterLab file browser's `/drive`; `/.pi/agent/auth.json` is not exposed.
  File-based extensions and skills are not loaded by default. Workspace
  context files load only through `createJupyterResourceLoader()`.
- **Shell:** `bash` uses a fresh cockle shell for each call. It is unavailable
  unless JupyterLite's terminal extension provides cockle commands. The manual
  test site installs `jupyterlite-terminal` for this (see
  [Manual integration test](#manual-integration-test)).
- **Jupyter commands:** `discover_commands` and `execute_command` are opt-in
  and require the `jupyter-ai-command-tools` host bridge and the
  `jupyterlab_ai_commands` extension. `execute_command` asks for approval
  before calling a JupyterLab command. The dialog offers "Approve once",
  "Approve for this session" (that command ID), and "Approve all commands for
  this session". Session approvals reset when the page reloads. File writes and
  shell commands use the same dialog, with "Approve for this session" scoped to
  the exact path or command.
- **Images:** they are passed through without resizing, because Pi's image
  library needs Node.
- **Providers:** the provider must accept browser requests (CORS). Bedrock
  and OAuth login need Node.
- **HTML output:** the example notebook displays `text/html` from Jupyter
  command results without a sandbox, so model-generated HTML runs in the
  JupyterLab page. Sanitize or sandbox such output before reusing that cell
  outside a trusted test.

## Usage

```javascript
import {
  createAgentSession,
  createJupyterTools,
  defineTool,
  InMemoryCredentialStore,
  ModelRuntime,
} from "@jupyterlite/pi-coding-agent";

// Set credentials first: Pi picks the initial model from providers with a key.
const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
});
await modelRuntime.setRuntimeApiKey("anthropic", apiKey);

const { session } = await createAgentSession({
  modelRuntime,
  customTools: createJupyterTools(),
});
try {
  await session.prompt("Explain closures in one paragraph");
  const text = session.getLastAssistantText();
  display({ _toMime: () => ({ "text/markdown": text, "text/plain": text }) });
} finally {
  session.dispose();
}
```

Get the key at run time, and never write it in notebook source. Everything
after `createAgentSession()` is the upstream SDK: `subscribe()`, `abort()`,
`steer()`, `followUp()`, and so on.

The JavaScript kernel treats ordinary objects passed to `display()` as values
and renders them as JSON. Wrap a raw MIME bundle in `_toMime()` to render its
MIME types instead.

## A2UI forms

Opt in to the `a2ui_form` tool by adding `createA2uiFormTool()` to the session's
custom tools:

```javascript
import {
  createAgentSession,
  createA2uiFormTool,
  createJupyterTools,
} from "@jupyterlite/pi-coding-agent";

const { session } = await createAgentSession({
  customTools: [...createJupyterTools(), createA2uiFormTool()],
});
try {
  await session.prompt("Ask me for the information you need to continue.");
} finally {
  session.dispose();
}
```

The tool description is included in its tool schema. To make it explicit in
the system prompt as well, create the tool once, append its `description` with
`DefaultResourceLoader.appendSystemPromptOverride`, and pass both the tool and
loader when creating the session. This must happen before the session is
created; the focused manual notebook demonstrates the pattern while keeping
other resource loading disabled.

Run the notebook cell with `allow_stdin: true`. The form uses the active
execution's stdin channel, so the cell must await `session.prompt()` until the
agent run finishes; returning early ends the execution and makes form input
unavailable. Agent-authored forms are sent to the model provider with the
user's answers, so never enter passwords, API keys, or other secrets in them.
Stopping Pi ends the tool call immediately. An aborted stdin form can remain
visible until the cell ends; replies to it are discarded. The frontend needs
the A2UI stdin bridge to render the form instead of a plain text prompt.

## Development

Run these commands from the `pi-coding-agent/` directory.

```bash
npm install
npm run build          # dist/index.js, dist/index.d.ts, dist/THIRD-PARTY-LICENSES.txt
npm run typecheck      # sources and tests
npm test               # unit tests (Node)
npm run test:browser   # headless Chrome, page and worker, mocked Anthropic API
```

`test:browser` uses `/usr/bin/google-chrome`; set `CHROME_PATH` to use another
Chrome or Chromium binary.

`build.mjs` maps Node built-ins and Node-only packages to `src/shims`. When
you update Pi, change both pinned versions, rebuild, and run both test
suites. A failure while the module loads usually means a new Node API needs
a shim.

## Manual integration test

Open [the Pi tools test notebook](../examples/pi-agent-tools-manual-test.ipynb)
in JupyterLite with the JavaScript kernel and host-tools extension enabled.
It loads the locally built package from
`/files/pi-coding-agent/dist/index.js`. `yarn run build:test-site` at the
repository root builds this bundle and copies it into that location. The
URL must use the same hostname as the JupyterLite page (`localhost` and
`127.0.0.1` are different browser origins). The notebook covers the host
bridge, credentials, conversation state, file tools, shell approval,
cancellation, and session cleanup. It reads the API key from
`api_key.txt` next to the notebook in the JupyterLite workspace when that file
exists (the repository's `examples/api_key.txt`, which is gitignored), and
otherwise requests it through the host's password dialog; the key is never
entered into notebook source.

For a focused interactive form check, open
[the A2UI form test notebook](../examples/pi-agent-a2ui-form-manual-test.ipynb).
It exercises a real `a2ui_form` call, submission, and cancellation without
adding the form tool to the broader tools test session.

The test site needs these dependencies, installed in the same Python
environment:

- `jupyterlite-core==0.8.7` builds the site.
- `jupyterlite-pyodide-kernel==0.8.7` provides the Pyodide (Python) kernel that
  the site launches alongside the JavaScript kernel.
- `jupyterlite-terminal==1.8.0` provides the terminal extension, which supplies
  the cockle shell commands used by `bash`. Without it the notebook's bash cell
  fails with `The JupyterLite cockle shell is unavailable`.
- The JavaScript kernel wheel (`jupyterlite_javascript_kernel`), built from
  the repository root, one directory above this package.
- The `jupyterlab-widgets` extension must come from the sibling
  [`ipywidgets` checkout](../../ipywidgets/python/jupyterlab_widgets), which
  contains the JupyterLite A2UI stdin renderer; the PyPI wheel does not include
  this bridge.

```sh
python -m pip install "jupyterlite-core==0.8.7" "jupyterlite-pyodide-kernel==0.8.7" "jupyterlite-terminal==1.8.0" jupyter-server
# Run from the repository root with the sibling ipywidgets checkout available.
python -m pip wheel --no-deps -w /tmp/widgets-wheel ../ipywidgets/python/jupyterlab_widgets
python -m pip install --force-reinstall /tmp/widgets-wheel/jupyterlab_widgets-*.whl
# Run from the repository root. Rebuild the runtime first; the wheel build can
# reuse existing labextension files and otherwise package a stale kernel.
yarn run build:prod
python -m pip wheel --no-deps -w /tmp/kernel-wheel .
python -m pip install /tmp/kernel-wheel/jupyterlite_javascript_kernel-*.whl
# Builds this bundle, the site from examples/, and stages the bundle in the site.
yarn run build:test-site /tmp/pi-site
# Serve the already-built static site (keep it running while testing).
python -m http.server 8891 --bind 127.0.0.1 --directory /tmp/pi-site
```

Open
`http://127.0.0.1:8891/lab/index.html?path=pi-agent-a2ui-form-manual-test.ipynb`
for the focused A2UI form check.

`scripts/build-test-site.sh` runs `jupyter lite build --contents examples`,
the same `examples/` input CI uses, and then copies `dist/index.js` into
`files/pi-coding-agent/dist/` because `jupyter lite build` does not include
the `pi-coding-agent/` folder. Rerun it after every build, since
`jupyter lite build` clears the output directory. The build copies all of
`examples/`, including a local `api_key.txt` if one is present, so do not
share the output of a build made while that file exists.

## License

This project is licensed under the [Apache License 2.0](LICENSE). Third-party
notices for bundled dependencies are included in `licenses/` and in the
generated `dist/THIRD-PARTY-LICENSES.txt`.
