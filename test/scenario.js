// Runs in a page or a module worker; mirrors the notebook usage in design.md.
import {
  createAgentSession,
  defineTool,
  InMemoryCredentialStore,
  ModelRuntime
} from '../dist/index.js';

export async function run() {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null
  });
  await modelRuntime.setRuntimeApiKey('anthropic', 'test-key');

  const echo = defineTool({
    name: 'echo',
    label: 'Echo',
    description: 'Echo the given text back.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text']
    },
    async execute(_id, params) {
      return { content: [{ type: 'text', text: `echo:${params.text}` }] };
    }
  });

  const { session } = await createAgentSession({
    modelRuntime,
    customTools: [echo]
  });
  const events = [];
  const unsubscribe = session.subscribe(event => events.push(event.type));
  try {
    await session.prompt('Call echo with hello');
    const first = session.getLastAssistantText();
    await session.prompt('And again');
    const second = session.getLastAssistantText();

    const started = Date.now();
    const slow = session.prompt('slow').then(
      () => 'resolved',
      error => `rejected: ${error.message}`
    );
    await new Promise(resolve => setTimeout(resolve, 300));
    await session.abort();
    const aborted = await slow;
    return {
      abortMs: Date.now() - started,
      aborted,
      lastStopReason: session.messages.at(-1)?.stopReason,
      model: `${session.model?.provider}/${session.model?.id}`,
      activeTools: session.getActiveToolNames(),
      first,
      second,
      messages: session.messages.length,
      settled: events.includes('agent_settled'),
      toolEnded: events.includes('tool_execution_end')
    };
  } finally {
    unsubscribe();
    session.dispose();
  }
}

export async function runWithoutCredentials() {
  const { session, modelFallbackMessage } = await createAgentSession();
  try {
    await session.prompt('hello');
    return { modelFallbackMessage, outcome: 'resolved', text: session.getLastAssistantText() };
  } catch (error) {
    return { modelFallbackMessage, outcome: `rejected: ${error.message}` };
  } finally {
    session.dispose();
  }
}
