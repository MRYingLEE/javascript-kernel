# SDK Examples

Programmatic usage of pi-coding-agent via `createAgentSession()` and `createAgentSessionRuntime()`.

The runtime example shows how to build a recreate function that closes over process-global fixed inputs and recreates cwd-bound services and sessions as the active session cwd changes.

## Examples

| File | Description |
|------|-------------|
| `01-minimal.ipynb` | Simplest usage with all defaults |
| `02-custom-model.ipynb` | Select model and thinking level |
| `03-custom-prompt.ipynb` | Replace or modify system prompt |
| `04-skills.ipynb` | Discover, filter, or replace skills |
| `05-tools.ipynb` | Built-in tool allowlists |
| `06-extensions.ipynb` | Logging, blocking, result modification |
| `07-context-files.ipynb` | AGENTS.md context files |
| `08-prompt-templates.ipynb` | File-based prompt templates |
| `09-api-keys-and-oauth.ipynb` | API key resolution, OAuth config |
| `10-settings.ipynb` | Override compaction, retry, terminal settings |
| `11-sessions.ipynb` | In-memory sessions, session info |
| `12-full-control.ipynb` | Replace everything, no discovery |
| `13-session-runtime.ipynb` | Manage runtime-backed session replacement |
| `14-codemode-mcp.ipynb` | Add the `codemode`, `tool_search`, and MCP extensions |

The original TypeScript examples ran under Node. The notebooks run in the JupyterLite
site built from this repository. Each notebook loads the shared [pi-init.js](./pi-init.js)
in its first code cell, and the rest of the cells are the original example code.

## Running in JupyterLite

1. Build the test site (see the root README).
2. Open `pi-sdk/01-minimal.ipynb` in JupyterLite and run the first code cell (`NN-init`).
   It loads `pi-init.js`. If `/drive/api_key.txt` does not exist, a dialog asks for the
   Agnes API key. Each page load asks again.
3. Run the example cell.

Browser differences from the Node examples:

- Examples 02 and 12 use the Agnes model `agnes-3.0-flash`.
- File tools (`read`, `write`, `edit`, `ls`, `find`, `grep`) work on `/drive/pi-sdk`.
  The `bash` tool runs through the `jupyterlite-terminal` extension. Each shell command
  asks for approval first.
- Node built-ins are not available. Sessions use `SessionManager.inMemory()`, so the
  disk-backed `create`, `continueRecent`, `list`, and `open` calls are replaced. Example
  10 still prints a warning that it cannot flush settings to disk.
- Example 14 registers `codemode` and `tool_search` as active tools. Running `codemode`
  fails in the browser, because the QuickJS WASM module is resolved with Node's
  `createRequire`.

## Quick Reference

```typescript
import { getModel } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();

// Minimal
const { session } = await createAgentSession({ modelRuntime });

// Custom model
const model = getModel("anthropic", "claude-opus-4-5");
const { session } = await createAgentSession({ model, thinkingLevel: "high", modelRuntime });

// Modify prompt
const loader = new DefaultResourceLoader({
  systemPromptOverride: (base) => `${base}\n\nBe concise.`,
});
await loader.reload();
const { session } = await createAgentSession({ resourceLoader: loader, modelRuntime });

// Read-only
const { session } = await createAgentSession({ tools: ["read", "grep", "find", "ls"], modelRuntime });

// In-memory
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

// Full control
const customRuntime = await ModelRuntime.create({
  authPath: "/my/app/auth.json",
  modelsPath: "/my/app/models.json",
});
await customRuntime.setRuntimeApiKey("anthropic", process.env.MY_KEY!);

const resourceLoader = new DefaultResourceLoader({
  systemPromptOverride: () => "You are helpful.",
  extensionFactories: [myExtension],
  skillsOverride: () => ({ skills: [], diagnostics: [] }),
  agentsFilesOverride: () => ({ agentsFiles: [] }),
  promptsOverride: () => ({ prompts: [], diagnostics: [] }),
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  model,
  modelRuntime: customRuntime,
  resourceLoader,
  tools: ["read", "bash", "my_tool"],
  customTools: [myTool],
  sessionManager: SessionManager.inMemory(),
  settingsManager: SettingsManager.inMemory(),
});

// Run prompts
session.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});
await session.prompt("Hello");
```

## Options

| Option | Default | Description |
|--------|---------|-------------|
| `modelRuntime` | Runtime using `agentDir/auth.json` and `models.json` | Canonical model and authentication runtime |
| `cwd` | `process.cwd()` | Working directory |
| `agentDir` | `~/.pi/agent` | Config directory |
| `model` | From settings/first available | Model to use |
| `thinkingLevel` | From settings/"off" | off, low, medium, high |
| `tools` | `["read", "bash", "edit", "write"]` built-ins | Allowlist tool names across built-in, extension, and custom tools |
| `customTools` | `[]` | Additional tool definitions |
| `resourceLoader` | DefaultResourceLoader | Resource loader for extensions, skills, prompts, themes, and context files |
| `sessionManager` | `SessionManager.create(cwd)` | Persistence |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` | Settings overrides |

## Events

```typescript
session.subscribe((event) => {
  switch (event.type) {
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      break;
    case "tool_execution_start":
      console.log(`Tool: ${event.toolName}`);
      break;
    case "tool_execution_end":
      console.log(`Result: ${event.result}`);
      break;
    case "agent_settled":
      console.log("Done");
      break;
  }
});
```
