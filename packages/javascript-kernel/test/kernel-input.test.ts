// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { KernelMessage } from '@jupyterlab/services';
import type { IRuntimeBackend } from '../src/runtime_backends';
import type { RuntimeOutputMessage } from '../src/runtime_protocol';
import { JavaScriptRuntimeEvaluator } from '../src/runtime_evaluator';

jest.doMock('../src/runtime_backends', () => ({}));
jest.doMock('@jupyterlite/services', () =>
  jest.requireActual('@jupyterlite/services/lib/kernel/base')
);

const backend: jest.Mocked<IRuntimeBackend> = {
  ready: Promise.resolve(),
  dispose: jest.fn(),
  execute: jest.fn(),
  replyInput: jest.fn(),
  cancelInput: jest.fn(),
  cancelInputs: jest.fn(),
  complete: jest.fn(),
  inspect: jest.fn(),
  isComplete: jest.fn(),
  handleCommOpen: jest.fn(),
  handleCommMsg: jest.fn(),
  handleCommClose: jest.fn()
};

describe('JavaScript kernel stdin routing', () => {
  let originalCrypto: PropertyDescriptor | undefined;
  beforeEach(() => {
    jest.clearAllMocks();
    originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    let nextId = 0;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => `input-${++nextId}` }
    });
  });

  afterEach(() => {
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      Reflect.deleteProperty(globalThis, 'crypto');
    }
  });

  it('accepts only replies for pending requests in the originating session', async () => {
    const { KernelMessage: messages } = await import('@jupyterlab/services');
    const { JavaScriptKernel } = await import('../src/kernel');
    class TestKernel extends JavaScriptKernel {
      protected createBackend(): IRuntimeBackend {
        return backend;
      }

      emit(message: RuntimeOutputMessage): void {
        this.processRuntimeMessage(message);
      }
    }

    let finish!: (value: KernelMessage.IExecuteReplyMsg['content']) => void;
    backend.execute.mockReturnValue(new Promise(resolve => (finish = resolve)));
    backend.replyInput.mockResolvedValue(true);
    const sent: KernelMessage.IMessage[] = [];
    const kernel = new TestKernel({
      id: 'kernel',
      name: 'javascript',
      location: '',
      sendMessage: message => sent.push(message)
    });
    const execute = messages.createMessage<KernelMessage.IExecuteRequestMsg>({
      channel: 'shell',
      msgType: 'execute_request',
      session: 'client',
      content: {
        code: '',
        silent: false,
        store_history: true,
        user_expressions: {},
        allow_stdin: true,
        stop_on_error: true
      }
    });
    const running = kernel.handleMessage(execute);
    await Promise.resolve();
    kernel.emit({
      type: 'input_request',
      requestId: 'runtime-input',
      parentMessageId: execute.header.msg_id,
      content: { prompt: 'value', password: false }
    });
    kernel.emit({
      type: 'input_request',
      requestId: 'aborted-input',
      parentMessageId: execute.header.msg_id,
      content: { prompt: 'aborted', password: false }
    });
    const [request, aborted] = sent.filter(messages.isInputRequestMsg);
    if (!request || !aborted) {
      throw new Error('Input request missing');
    }
    expect(request.parent_header).toEqual(execute.header);
    const reply = (session: string, input = request) =>
      messages.createMessage<KernelMessage.IInputReplyMsg>({
        channel: 'stdin',
        msgType: 'input_reply',
        session,
        parentHeader: input.header,
        content: { status: 'ok', value: 'answer' }
      });
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const countBeforeReply = sent.length;
    kernel.emit({
      type: 'input_aborted',
      requestId: 'aborted-input',
      parentMessageId: execute.header.msg_id
    });
    await kernel.handleMessage(reply('client', aborted));
    await kernel.handleMessage(reply('other'));
    expect(backend.replyInput).not.toHaveBeenCalled();
    await kernel.handleMessage(reply('client'));
    expect(backend.replyInput).toHaveBeenCalledWith('runtime-input', 'answer');
    await kernel.handleMessage(reply('client'));
    expect(backend.replyInput).toHaveBeenCalledTimes(1);
    expect(kernel.parentHeader).toEqual(execute.header);
    expect(sent).toHaveLength(countBeforeReply);
    finish({ status: 'ok', execution_count: 1, user_expressions: {} });
    await running;
    warning.mockRestore();
    kernel.dispose();
  });

  it.each(['reply', 'interrupt'] as const)(
    'keeps real base-kernel execution pending until %s',
    async action => {
      const { KernelMessage: messages } = await import('@jupyterlab/services');
      const { JavaScriptKernel } = await import('../src/kernel');
      class TestKernel extends JavaScriptKernel {
        protected createBackend(): IRuntimeBackend {
          return backend;
        }

        emit(message: RuntimeOutputMessage): void {
          this.processRuntimeMessage(message);
        }
      }
      const evaluator = new JavaScriptRuntimeEvaluator({
        globalScope: window,
        onOutput: message => kernel.emit(message)
      });
      backend.execute.mockImplementation((code, count, parent, allow) =>
        evaluator.execute(code, count, parent, allow)
      );
      backend.replyInput.mockImplementation(async (id, value) =>
        evaluator.replyInput(id, value)
      );
      backend.cancelInputs.mockImplementation(async reason =>
        evaluator.cancelInputs(reason)
      );
      const sent: KernelMessage.IMessage[] = [];
      let received!: (request: KernelMessage.IInputRequestMsg) => void;
      const waiting = new Promise<KernelMessage.IInputRequestMsg>(
        resolve => (received = resolve)
      );
      const kernel = new TestKernel({
        id: 'kernel',
        name: 'javascript',
        location: '',
        sendMessage: message => {
          sent.push(message);
          if (messages.isInputRequestMsg(message)) {
            received(message);
          }
        }
      });
      const execute = messages.createMessage<KernelMessage.IExecuteRequestMsg>({
        channel: 'shell',
        msgType: 'execute_request',
        session: 'client',
        content: {
          code: 'await Jupyter.input("value")',
          silent: false,
          store_history: true,
          user_expressions: {},
          allow_stdin: true,
          stop_on_error: true
        }
      });
      try {
        const running = kernel.handleMessage(execute);
        const request = await waiting;
        expect(request.parent_header).toEqual(execute.header);
        expect(
          sent.filter(
            message =>
              messages.isStatusMsg(message) &&
              message.content.execution_state === 'idle'
          )
        ).toHaveLength(0);
        if (action === 'reply') {
          await kernel.handleMessage(
            messages.createMessage<KernelMessage.IInputReplyMsg>({
              channel: 'stdin',
              msgType: 'input_reply',
              session: 'client',
              parentHeader: request.header,
              content: { status: 'ok', value: 'answer' }
            })
          );
        } else {
          await kernel.interrupt();
        }
        await running;
        const reply = sent.find(messages.isExecuteReplyMsg);
        expect(reply?.content.status).toBe(action === 'reply' ? 'ok' : 'error');
        expect(
          sent.filter(
            message =>
              messages.isStatusMsg(message) &&
              message.content.execution_state === 'idle'
          )
        ).toHaveLength(1);
        expect(kernel.parentHeader).toEqual(execute.header);
      } finally {
        kernel.dispose();
        evaluator.dispose();
      }
    }
  );
});
