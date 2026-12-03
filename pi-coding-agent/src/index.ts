import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  createAgentSession as createPiAgentSession,
  ModelRuntime,
  type CreateAgentSessionOptions,
  type CreateAgentSessionResult,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent';
import { emptyResourceLoader } from './resource-loader';
export { createA2uiFormTool } from './a2ui-form-tool';
export type {
  A2uiFormErrorCode,
  A2uiFormToolDetails,
  IA2uiFormDisplay,
  IA2uiFormShowOptions,
  IA2uiInputResult
} from './a2ui-form-tool';
export { createJupyterTools } from './jupyter-tools';
export type { IJupyterToolsOptions } from './jupyter-tools';
export { createJupyterResourceLoader } from './resource-loader';
export type {
  IJupyterReloadOptions,
  IJupyterResourceLoader,
  IWorkspaceContextOptions
} from './resource-loader';

export * from '@earendil-works/pi-coding-agent';
export { InMemoryCredentialStore } from '@earendil-works/pi-ai';

const DEFAULT_CWD = '/';
const DEFAULT_AGENT_DIR = '/.pi/agent';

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
