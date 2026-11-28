import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  createAgentSession as createPiAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  type ResourceLoader,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent';
export { createJupyterTools } from './jupyter-tools';
export type { IJupyterToolsOptions } from './jupyter-tools';

export * from '@earendil-works/pi-coding-agent';
export { InMemoryCredentialStore } from '@earendil-works/pi-ai';

const DEFAULT_CWD = '/';
const DEFAULT_AGENT_DIR = '/.pi/agent';

/**
 * The resource loader of Pi's full-control example: no extensions, skills,
 * prompt templates, themes or context files, and Pi's default system prompt.
 */
function emptyResourceLoader(): ResourceLoader {
  return {
    getExtensions: () => ({
      extensions: [],
      errors: [],
      runtime: createExtensionRuntime()
    }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {}
  };
}

/**
 * Pi's `createAgentSession()` with in-memory services for the options the
 * caller omits, and without Pi's filesystem and shell tools unless the caller
 * selects tools.
 */
export async function createAgentSession(
  options: CreateAgentSessionOptions = {}
): Promise<CreateAgentSessionResult> {
  const cwd = options.cwd ?? DEFAULT_CWD;
  const selectsTools =
    options.tools !== undefined || options.noTools !== undefined;
  return createPiAgentSession({
    ...options,
    cwd,
    agentDir: options.agentDir ?? DEFAULT_AGENT_DIR,
    modelRuntime:
      options.modelRuntime ??
      (await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null
      })),
    settingsManager: options.settingsManager ?? SettingsManager.inMemory(),
    sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
    resourceLoader: options.resourceLoader ?? emptyResourceLoader(),
    noTools: selectsTools ? options.noTools : 'builtin'
  });
}
