// Shared setup for the Pi SDK notebooks in JupyterLite. Each notebook loads this
// module from its first code cell and uses the default export `pi`, which is the
// pi-coding-agent bundle plus the defaults below.
import * as bundle from '../pi-coding-agent/dist/index.js';

// The JupyterLab workspace root (`/drive`) is the `examples` folder of this repo.
const CWD = '/drive/pi-sdk';
const API_KEY_PATH = '/drive/api_key.txt';
const AGNES_PROVIDER = 'Agnes';
const AGNES_MODEL_ID = 'agnes-3.0-flash';

const host = globalThis.JupyterKernelHost;

async function readApiKey() {
  const stat = await host.call('jupyter-host', 'file.stat', { path: API_KEY_PATH });
  if (stat?.exists) {
    const { content } = await host.call('jupyter-host', 'file.read', { path: API_KEY_PATH });
    return content;
  }
  return host.call('jupyter-host', 'credential.prompt', { provider: AGNES_PROVIDER });
}

async function registerAgnes(modelRuntime, apiKey) {
  modelRuntime.registerProvider(AGNES_PROVIDER, {
    name: AGNES_PROVIDER,
    api: 'openai-completions',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    headers: {},
    models: [
      {
        id: AGNES_MODEL_ID,
        name: AGNES_MODEL_ID,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 128000,
        maxTokens: 16384,
        samplingParams: { temperature: 0.7 }
      }
    ]
  });
  if (apiKey) await modelRuntime.setRuntimeApiKey(AGNES_PROVIDER, apiKey);
  return modelRuntime.getModel(AGNES_PROVIDER, AGNES_MODEL_ID);
}

let apiKey = '';
try {
  const entered = await readApiKey();
  if (typeof entered === 'string') apiKey = entered.trim();
} catch (error) {
  console.warn('No API key was provided:', error.message);
}
if (!apiKey) console.warn('No Agnes API key is set. Model calls will fail until one is entered.');

const modelRuntime = await bundle.ModelRuntime.create({
  credentials: new bundle.InMemoryCredentialStore(),
  modelsPath: null
});
const model = await registerAgnes(modelRuntime, apiKey);

// Notebook cells cannot use Node's `process`. This shim covers the calls the examples make.
// Output is printed by complete lines, so a streamed line ends with `process.stdout.write('\n')`.
let pendingText = '';
const stdout = {
  write(text) {
    pendingText += String(text);
    const lines = pendingText.split('\n');
    pendingText = lines.pop();
    for (const line of lines) console.log(line);
    return true;
  }
};
const process = { cwd: () => CWD, env: {}, stdout };

// Same as the package's createAgentSession, but it uses the Agnes runtime and the
// notebook working directory unless the example passes its own. The browser has no
// Node filesystem, so file and shell tools go through the JupyterLab host instead.
async function createAgentSession(options = {}) {
  const defaults = options.modelRuntime ? { cwd: CWD } : { cwd: CWD, modelRuntime, model };
  const customTools = bundle.createJupyterTools({ cwd: CWD });
  return bundle.createAgentSession({ customTools, ...defaults, ...options });
}

export default {
  ...bundle,
  createAgentSession,
  modelRuntime,
  model,
  process,
  registerAgnes
};
