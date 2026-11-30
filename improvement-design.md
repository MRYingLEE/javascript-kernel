# Design: A more useful Pi agent in the JavaScript kernel

## Decision

Keep `@jupyterlite/pi-coding-agent` a small, standalone browser SDK package.
Improve the agent first by letting a notebook opt in to **project context and
skills from the Jupyter workspace**, with bounded reads and an explicit
workspace trust choice.

Borrow the resource-loading and trust concepts from
[`jupyter-ai-pi-lite`](../jupyter-ai-pi-lite/packages/pi-lite/src/runtime/host.ts),
but do not depend on or transplant its `PiHost`, drive mirror, credential
manager, chat UI, or terminal runtime. Those run in the JupyterLab page and
have capabilities the iframe or worker kernel does not have.

Keep the current safe defaults: no workspace context, no persistence, and no
tools unless a notebook opts in. This makes the improvement additive and
preserves the package's current SDK behavior.

## Why this is the first improvement

The package already supplies useful host-backed file, shell, and optional
Jupyter command tools. However, the session's default resource loader is
empty, so Pi does not discover project instructions or skills. A user can
ask Pi to read a known file, but Pi does not automatically know which project
guidance or skills are available.

Pi Lite demonstrates useful behavior: project-aware context, skills, bounded
resource mirroring, and trust decisions. Its implementation is not directly
reusable here: Pi Lite runs in the JupyterLab extension and can access
JupyterLab services, while this package runs in an isolated kernel runtime and
communicates through `JupyterKernelHost.call()`.

| Pi Lite capability | Kernel adaptation |
| --- | --- |
| Project context and skills | Reuse the idea; load only user-selected or explicitly enabled workspace resources through the host bridge. |
| Drive mirror and virtual filesystem | Do not copy. The kernel already has host-backed `file.list` and `file.read`; avoid duplicating workspace files in the SDK's shim filesystem. |
| Project trust | Require host approval for each context load initially; consider a persistent per-workspace trust choice later. |
| Credentials and provider setup | Keep the current credential prompt bridge and in-memory runtime. Do not copy Pi Lite's settings UI or persistent credential manager. |
| Persistent sessions | Valuable follow-up, but design separately because transcripts are sensitive and survive kernel restarts. |
| Image resizing | Useful follow-up for large image inputs; requires a browser-compatible implementation and should not block project context. |

## Goals

- Let the agent use relevant, user-approved workspace guidance and skills.
- Keep all file access under the existing `/drive` host boundary.
- Make discovery opt-in, inspectable, bounded, and abortable.
- Preserve the current import surface and default behavior.
- Work in both iframe and worker kernel modes; do not require DOM globals.
- Surface invalid files, denied access, and resource-limit diagnostics instead
  of silently skipping errors.

## Non-goals

- Reproducing Pi Lite's chat persona, terminal command, settings UI, or
  JupyterLab service integration.
- Enabling Pi extensions, package installation, MCP configuration, or arbitrary
  resource code from the notebook workspace.
- Treating `cwd` as an authorization boundary. The host remains responsible
  for path validation and workspace confinement.
- Persisting credentials or transcripts as part of the first milestone.

## Proposed first milestone: workspace context

### Public API

Add an opt-in helper that constructs a Pi `ResourceLoader` from a small,
explicit set of workspace context files. Keep `createAgentSession()` defaults
unchanged. Start with project guidance such as `AGENTS.md`; add skills only
after the context-file path is proven.

Illustrative API (names and exact types to be confirmed in a prototype):

```javascript
import {
  createAgentSession,
  createJupyterResourceLoader,
  createJupyterTools
} from "@jupyterlite/pi-coding-agent";

const cwd = "/drive/projects/demo";
const resourceLoader = await createJupyterResourceLoader({
  cwd,
  contextFiles: ["AGENTS.md", "README.md"]
});

const { session } = await createAgentSession({
  cwd,
  resourceLoader,
  customTools: createJupyterTools({ cwd })
});
```

The helper should:

1. Accept a normalized `/drive` workspace root and explicit context-file
   selections. Resolve relative paths against that root; reject
   absolute paths outside `/drive`, traversal, and the Pi credential file. Do
   not infer the workspace from a kernel-supplied `cwd` or scan all of
   `/drive`.
2. Ask the host to validate, preview, and approve the exact files before
   returning their contents. The host should show paths and sizes in a
   JupyterLab dialog. Declining cancels loading.
3. Use a single bounded host operation (for example
   `workspace.context.load`) on the existing `jupyter-host` bridge. The host
   enforces file-count and byte limits, rejects unsupported file types, checks
   cancellation between reads, and returns validated file contents. Do not
   copy files into the Pi filesystem.
4. Return a Pi-compatible `ResourceLoader` with project guidance exposed as
   `getAgentsFiles()`. `reload()` must repeat the bounded validation and
   approval flow; it must not install or execute extensions.
5. Return visible diagnostics for unreadable, malformed, duplicate, or
   over-limit resources. Never silently omit a selected file.

The package can implement the loader against Pi's public `ResourceLoader`
contract. It should not use `DefaultResourceLoader` against the kernel's
read-only filesystem shim: that loader expects filesystem access which does
not represent `/drive`.

### Trust and limits

- The feature is disabled unless the notebook explicitly creates and passes
  the loader.
- Show the exact workspace root, paths, and sizes in the host before content
  is returned to the kernel and included in model context. Require approval
  for each load in the first version; consider a persistent per-workspace
  trust choice only after the one-time flow is validated.
- Treat project instructions and skills as untrusted content. They may guide
  the model but never override host authorization, tool approval, or path
  validation.
- Enforce limits in the host, not only in the SDK: maximum selected file count,
  maximum total bytes, and maximum per-file size. Return an explicit
  diagnostic when a limit is reached.
- The initial API has no automatic discovery. Still reject the credential path
  in the host and make the user confirm the selected content.
- Keep abort signals wired through the approval dialog and reads. Do not cache
  workspace content longer than the loader/session lifetime.

### Host boundary

The kernel package should continue to use the existing `jupyter-host` bridge.
The new operation should accept only an explicit root and file list, enforce
the same `/drive` and credential-path rules as current file operations, show
the approval dialog, and return bounded contents. It must not accept arbitrary
recursive globbing. Do not create a second workspace-access protocol in Pi
Lite or weaken the existing `/drive` checks.

The trust decision must not be a boolean supplied only by untrusted notebook
code and then treated as host authorization. Notebook code may opt into
context; the host still independently validates every path and read.

## Follow-up: workspace skills

Skills are a worthwhile Pi Lite concept, but should follow the context-file
milestone. Skill discovery needs directory enumeration and frontmatter
validation, while invocation must remain compatible with Pi's `Skill` model
and the existing host-backed `read` tool. Prototype how to represent
approved, host-backed skill paths without relying on Pi's filesystem-based
`loadSkillsFromDir()`. Keep the same explicit selection, host approval,
resource limits, and no-extension-execution policy.

Do not silently enable `.pi/` or `.agents/` discovery wholesale. Start with
explicit skill directories and display every discovered `SKILL.md` file before
including it in the resources.

## Follow-up candidates

### 1. Restart-safe sessions

Today the default `SessionManager.inMemory()` loses conversation history when
the session or kernel is disposed. Persistence could improve notebook
continuity, but transcripts may contain prompts, code, tool output, and
personal data.

Prototype a separate, opt-in session store (likely origin-scoped IndexedDB,
not `/drive`) with:

- explicit enablement and workspace/session scoping;
- list, resume, delete, and export controls;
- a clear way to disable persistence and delete stored transcripts;
- no credentials in the stored data;
- size limits, schema/version migration, and recovery diagnostics.

Do not silently turn on Pi Lite-style persistence or put transcripts beside
notebooks by default. Confirm the SDK's session-entry serialization contract in
the prototype before choosing the public API.

### 2. Browser-side image resizing

The current host-backed tools pass image bytes to Pi without resizing. A
browser-native implementation could reduce request size, but must work in both
workers and iframes, preserve supported formats/orientation where possible,
and report failures explicitly. Prototype against the existing Pi read-tool
options and browser primitives before adding a dependency or copying Pi Lite's
Node-oriented image processor.

### 3. Convenience and onboarding

Pi Lite's provider and chat UI is not a fit for notebook kernels. Keep
credential entry in the host password dialog and document a short, safe
notebook setup flow. Consider a higher-level convenience helper only if
real-world usage shows repeated setup or output-rendering boilerplate; do not
replace the upstream-compatible `createAgentSession()` API.

## Implementation sequence

1. **Prototype the resource loader** against the pinned Pi SDK's `ResourceLoader`
   interface and test it with mocked host calls. Keep the public API opt-in.
2. **Implement and test host-side limits and path checks** before enabling
   discovery. Verify credential denial and `/drive` confinement.
3. **Add a manual notebook scenario** covering context-file use, denied paths,
   cancellation, and resource-limit diagnostics in both iframe and worker
   modes where applicable.
4. **Document the setup and trust model** in the README after the API and
   behavior are validated.
5. **Evaluate session persistence and image resizing independently**; do not
   bundle them into the first release.

## Acceptance criteria

- Existing users see no behavior change unless they opt in.
- The helper returns a valid Pi `ResourceLoader` and loads selected project
  instructions through the host bridge.
- No context file is read outside the selected `/drive` root.
- The host rejects traversal, credential-file access, and over-limit requests,
  even if a notebook bypasses helper validation.
- Cancellation stops discovery; malformed or inaccessible resources produce
  visible diagnostics.
- No extension code, package installation, or filesystem mirroring occurs.
- Build, unit tests, browser tests, and the manual JupyterLite scenario pass.

The later skills milestone should add acceptance coverage for explicit skill
selection, frontmatter diagnostics, and invoking an approved skill through the
existing `read` tool.
