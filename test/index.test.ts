import { beforeEach, describe, expect, it, vi } from 'vitest';

const piCreate = vi.hoisted(() => vi.fn(async (_options: unknown) => ({ session: {} })));

vi.mock('@earendil-works/pi-coding-agent', async importOriginal => ({
  ...(await importOriginal<object>()),
  createAgentSession: piCreate
}));

const { createAgentSession, ModelRuntime, SessionManager, SettingsManager } =
  await import('../src/index.ts');

function passedOptions() {
  return piCreate.mock.calls.at(-1)![0] as Record<string, any>;
}

describe('createAgentSession', () => {
  beforeEach(() => piCreate.mockClear());

  it('fills omitted options with in-memory services and no built-in tools', async () => {
    await createAgentSession();
    const options = passedOptions();

    expect(options.cwd).toBe('/');
    expect(options.agentDir).toBe('/.pi/agent');
    expect(options.modelRuntime).toBeInstanceOf(ModelRuntime);
    expect(options.settingsManager).toBeInstanceOf(SettingsManager);
    expect(options.sessionManager.isPersisted()).toBe(false);
    expect(options.sessionManager.getCwd()).toBe('/');
    expect(options.resourceLoader.getSystemPrompt()).toBeUndefined();
    expect(options.resourceLoader.getSkills().skills).toEqual([]);
    expect(options.resourceLoader.getExtensions().extensions).toEqual([]);
    expect(options.noTools).toBe('builtin');
  });

  it('passes supplied options through unchanged', async () => {
    const modelRuntime = {} as any;
    const settingsManager = SettingsManager.inMemory();
    const sessionManager = SessionManager.inMemory('/work');
    const resourceLoader = {} as any;
    const customTools = [] as any[];

    await createAgentSession({
      cwd: '/work',
      agentDir: '/agent',
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      customTools,
      noTools: 'all'
    });
    const options = passedOptions();

    expect(options.cwd).toBe('/work');
    expect(options.agentDir).toBe('/agent');
    expect(options.modelRuntime).toBe(modelRuntime);
    expect(options.settingsManager).toBe(settingsManager);
    expect(options.sessionManager).toBe(sessionManager);
    expect(options.resourceLoader).toBe(resourceLoader);
    expect(options.customTools).toBe(customTools);
    expect(options.noTools).toBe('all');
  });

  it('leaves tool selection to Pi when the caller supplies tools', async () => {
    await createAgentSession({ tools: ['read'] });
    expect(passedOptions().tools).toEqual(['read']);
    expect(passedOptions().noTools).toBeUndefined();
  });

  it('uses the session cwd for the default in-memory session', async () => {
    await createAgentSession({ cwd: '/work' });
    expect(passedOptions().sessionManager.getCwd()).toBe('/work');
  });
});
