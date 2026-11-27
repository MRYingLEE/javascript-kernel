# Pi integration research note (for javascript-kernel consumer package)

Sources: Pi monorepo (first-party), `packages/coding-agent` at `main`, fetched 2026-11-27. Repo `github.com/badlogic/pi-mono` redirects to `github.com/earendil-works/pi`. Base URL for all docs below: `https://github.com/earendil-works/pi/blob/main/packages/coding-agent/` (abbrev. **CA/**). Line numbers refer to the raw files.

## Package facts
- Package `@earendil-works/pi-coding-agent` v1.6.1, ESM, `engines.node >=22.19.0`, exports `.` and `./rpc-entry` — CA/package.json:2-3,5,14-20,94-95.
- SDK targets "a Node.js or Bun process" — CA/docs/sdk.md:3. No browser support is claimed in the docs I read (gap, not verified).

## Mode comparison
| | SDK | RPC (`--mode rpc`) | JSON (`--mode json`) | Print (`--print`) |
|---|---|---|---|---|
| Boundary | in-process TS | child process, JSONL stdin/stdout | child process, one-shot | child process, one-shot |
| Input | direct methods | commands on stdin | prompts as startup args | prompts as startup args |
| Output | typed events w/ cumulative snapshots | `response` + delta-only events | session header + delta-only events | final text only |
| Lifetime | until `dispose()` | long-lived; stdin EOF = orderly shutdown | one invocation | one invocation |
Sources: CA/docs/cli-integration.md:9-18,20-52,54-80; CA/docs/rpc.md:3-10,91-97; CA/docs/sdk.md:3-5,56.
This comparison is background only; the package design selects the SDK as its
sole Pi interface.
- JSON/RPC events: SDK `AgentSessionEvent` has cumulative `message`/`partial` snapshots; wire events strip them (`JsonAgentSessionEvent`) — CA/docs/json.md:72,198-218.
- Failed/aborted response in JSON mode does NOT give nonzero exit; print mode does — CA/docs/cli-integration.md:30,46.
- RPC success response to `prompt` only means accepted; wait for `agent_settled` (unless `disposition:"handled"`) — CA/docs/rpc.md:58-71; CA/docs/rpc-commands.md:37-40.
- RPC framing is strict LF JSONL; Node `readline` is explicitly unsafe (U+2028/2029) — CA/docs/rpc.md:50-56.
- `RpcClient` (Node) spawns `node <cliPath>` (default `dist/cli.js`), correlates IDs, has `promptAndWait` — CA/docs/cli-integration.md:72-78; CA/src/modes/rpc/rpc-client.ts:30,56,81,94,513.

## SDK details
- **Sessions**: `createAgentSession()` returns `{session}`; session owns one conversation, model, tools, queue, compaction, extension runtime — sdk.md:26-30. Persistent by default; `SessionManager.inMemory()` for no files; SessionManager is authoritative for context, assigning `session.agent.state.messages` does not replace it — sdk.md:36-50. `AgentSessionRuntime` (`newSession/switchSession/fork/importFromJsonl`) replaces the active session and recreates services; re-subscribe afterwards — sdk.md:58-60; CA/examples/sdk/13-session-runtime.ts:20-67.
- **Prompting/streaming**: `prompt()` resolves when run finishes incl. retries; while streaming must pass steer/follow-up or it rejects; `steer()`, `followUp()`, `abort()`, `waitForIdle()` — sdk.md:62-70. `subscribe(cb)` returns unsubscribe; `message_end` is authoritative; `agent_end` ≠ done, use `agent_settled` — sdk.md:72-94. Event catalogue (tool_execution_start/update/end, queue_update, compaction_*, auto_retry_*) — CA/docs/json.md:50-196.
- **Tools**: `tools`, `noTools`, `excludeTools`, `customTools` options — sdk.md:106. Defaults `read,bash,edit,write` — CA/docs/cli.md:132. A custom `cwd` is applied to built-in tools — CA/examples/sdk/05-tools.ts:6-8,31-39. Custom tools are registered through extensions via `pi.registerTool({name,parameters(TypeBox),execute(...)→{content,details}})` — CA/docs/extensions.md:90-103; CA/examples/sdk/05-tools.ts:9-10.
- **Skills**: Agent Skills spec (`SKILL.md` dirs) — CA/docs/skills.md:3-11. Supplied via `ResourceLoader`; `DefaultResourceLoader` with `skillsOverride` can filter/add/synthesize skills (virtual `filePath`) — sdk.md:105-108; CA/examples/sdk/04-skills.ts:18-38. Custom `ResourceLoader` if host owns storage — sdk.md:108.
- **Extensions**: default discovery `~/.pi/agent/extensions`, `<cwd>/.pi/extensions`, settings; also `additionalExtensionPaths` and inline `extensionFactories` — CA/examples/sdk/06-extensions.ts:7-10,26-37. Extensions run with full OS permissions — CA/docs/extensions.md:7,125. Project-local resources load only after project trust (`project_trust` event) — extensions.md:127,429-432. SDK sessions do NOT include CLI built-in codemode/tool_search/MCP; add factories explicitly and call `session.bindExtensions()` — sdk.md:116.
- **Images/artifacts**: No separate "artifact" API found. Images are base64 `ImageContent {type:"image",data,mimeType}` — CA/docs/message-types.md:27-37. User messages and `ToolResultMessage.content` accept `(TextContent|ImageContent)[]`, plus tool-specific `details` — message-types.md:114,161-175. RPC `prompt/steer/follow_up` accept `images[]` — CA/docs/rpc-commands.md:15-17,44,54-59. Inference: a kernel should map `ImageContent` in `tool_execution_end.result.content` / `message_end` to Jupyter `image/png` display data; `details` carries custom artifacts.
- **cwd/model/auth**: `cwd` drives resource discovery, context files, session grouping, tool paths; pass explicitly — sdk.md:54. It is not a sandbox — CA/docs/security.md:19. Model: `model`, `thinkingLevel`, `scopedModels`, `modelRuntime` — sdk.md:102; `ModelRuntime.create({authPath, modelsPath})`, `getAvailable()`, `setRuntimeApiKey(provider,key)` — CA/examples/sdk/02-custom-model.ts:9-35; 09-api-keys-and-oauth.ts:17-34. Env vars (e.g. `ANTHROPIC_API_KEY`), `auth.json`, `!command` secret resolution — CA/docs/providers.md:12,20-33,75. CLI equivalents: `--provider/--model/--api-key/--session-dir/--no-session` — CA/docs/cli.md:65-102.
- **Lifecycle**: `session.dispose()` aborts work, invalidates extension contexts, removes listeners — sdk.md:56. Extension `session_start/session_shutdown` reasons — extensions.md:393. RPC shutdown: close stdin, allow time; SIGTERM/SIGHUP also graceful; second signal exits immediately — rpc.md:91-97.
- Security: treat model commands as untrusted; real isolation requires container/VM — CA/docs/security.md:3-21.

## OpenClaw (example only, not authority)
- `docs/concepts/agent-runtimes.md` describes "embedded harnesses" running inside OpenClaw's prepared agent loop and lists PI as a selectable runtime alongside Codex/Copilot: https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-runtimes.md (lines ~33-44, 114-116). I did not find a dedicated PI-integration doc (`docs/pi.md` 404). Takeaway only: an embedding host owns auth profiles/state itself (https://github.com/openclaw/openclaw/blob/main/docs/openclaw-agent-runtime.md:56). Not verified deeper.

## Browser and kernel findings (verified 2026-11-27)
- `noTools` is `"all" | "builtin"`, not a boolean; `"builtin"` drops `read/bash/edit/write` but keeps `customTools` — CA/src/core/sdk.ts:64-94.
- `AssistantMessage.content` is `(TextContent | ThinkingContent | ToolCall)[]`; images only appear in user and tool-result messages — `packages/ai/src/types.ts:609-611`.
- Pi's [full-control example](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/sdk/12-full-control.ts) builds every service explicitly: `ModelRuntime.create`, `SettingsManager.inMemory`, `SessionManager.inMemory(cwd)`, and an object-literal `ResourceLoader` with empty resources.
- `ModelRuntime.create({ credentials, modelsPath: null })` avoids `auth.json` and `models.json` (in-memory models store) — CA/src/core/model-runtime.ts:110-126,218-227. `InMemoryCredentialStore` is exported by `pi-ai` (`packages/ai/src/index.ts:21`), not by coding-agent.
- `createAgentSession` picks the initial model only from providers with configured auth, so credentials must be set before the call — CA/src/core/sdk.ts:214-250.
- A loader `getSystemPrompt()` returning `undefined` keeps Pi's default system prompt — CA/src/core/system-prompt.ts:152-153.
- Skills only advertise a `SKILL.md` path; the model loads it with a read tool — CA/docs/skills.md:43-45.
- `pi-ai` documents browser support (pass keys or a `CredentialStore`; Bedrock and OAuth login are Node-only) — packages/ai/README.md "Browser Usage". `pi-agent-core` imports no Node modules. Coding-agent does; Pi Lite runs it with ~20 Node shims and private `dist/` deep imports via rspack ([config](../jupyter-ai-pi-lite/packages/pi-lite/webpack.config.js)).
- The JavaScript kernel rewrites bare imports to `https://cdn.jsdelivr.net/npm/<pkg>/+esm` ([executor.ts](../javascript-kernel/packages/javascript-kernel/src/executor.ts)), so a shimmed package must publish a self-contained ESM file.

## Decision (inference from sources)

Use the coding-agent SDK as the sole Pi interface and publish it as a drop-in
browser build: upstream exports unchanged, plus `InMemoryCredentialStore`;
`createAgentSession()` fills omitted options with the in-memory services from
Pi's full-control example and defaults `noTools` to `"builtin"`. No wrapper
API, display helper, or bundled tools. `pi-agent-core`'s `Agent` was the
smaller, browser-native alternative, but it would drop coding-agent features
(system prompt, compaction, retries, skills, extensions), so it was rejected.
If bundling a public export fails, shim the Node module rather than switching
to CLI or RPC.
