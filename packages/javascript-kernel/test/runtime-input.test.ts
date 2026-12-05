// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { JavaScriptRuntimeEvaluator } from '../src/runtime_evaluator';
import { createRemoteRuntimeApi } from '../src/runtime_remote';
import type { RuntimeOutputMessage } from '../src/runtime_protocol';

describe('JavaScript runtime stdin', () => {
  let output: RuntimeOutputMessage[];
  let evaluator: JavaScriptRuntimeEvaluator;
  let originalCrypto: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    let nextId = 0;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => `input-${++nextId}` }
    });
    output = [];
    evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: window,
      onOutput: message => {
        output.push(message);
      }
    });
  });

  afterEach(() => {
    evaluator.dispose();
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      Reflect.deleteProperty(globalThis, 'crypto');
    }
  });

  it('waits for the matching reply and carries the execution identity', async () => {
    const execution = evaluator.execute(
      'await Jupyter.input("Your name")',
      1,
      'execute-id',
      true
    );
    const request = output.find(message => message.type === 'input_request');
    expect(request).toMatchObject({
      type: 'input_request',
      parentMessageId: 'execute-id',
      content: { prompt: 'Your name', password: false }
    });
    if (!request || request.type !== 'input_request') {
      throw new Error('Input request missing');
    }
    expect(evaluator.replyInput('other', 'wrong')).toBe(false);
    expect(evaluator.replyInput(request.requestId, 'Ada')).toBe(true);
    expect(evaluator.replyInput(request.requestId, 'late')).toBe(false);
    expect((await execution).status).toBe('ok');
    expect(output).toContainEqual(
      expect.objectContaining({ type: 'execute_result' })
    );
  });

  it('rejects disallowed stdin without emitting a request', async () => {
    const reply = await evaluator.execute(
      'await Jupyter.input("blocked")',
      1,
      'execute-id',
      false
    );
    expect(reply.status).toBe('error');
    expect(output).toContainEqual(
      expect.objectContaining({
        type: 'execute_error',
        bundle: expect.objectContaining({ ename: 'InputUnavailableError' })
      })
    );
    expect(output.some(message => message.type === 'input_request')).toBe(
      false
    );
  });

  it('aborts only the input request associated with its signal', async () => {
    const controller = new AbortController();
    Object.defineProperty(window, 'firstInputController', {
      configurable: true,
      value: controller
    });
    const execution = evaluator.execute(
      'await Promise.allSettled([Jupyter.input("first", false, { signal: firstInputController.signal }), Jupyter.input("second")])',
      1,
      'execute-id',
      true
    );
    const requests = output.filter(
      (
        message
      ): message is Extract<RuntimeOutputMessage, { type: 'input_request' }> =>
        message.type === 'input_request'
    );
    expect(requests).toHaveLength(2);

    controller.abort();

    expect(output.filter(message => message.type === 'input_aborted')).toEqual([
      {
        type: 'input_aborted',
        requestId: requests[0].requestId,
        parentMessageId: 'execute-id'
      }
    ]);
    expect(evaluator.replyInput(requests[0].requestId, 'late')).toBe(false);
    expect(evaluator.replyInput(requests[1].requestId, 'answer')).toBe(true);
    expect((await execution).status).toBe('ok');
    Reflect.deleteProperty(window, 'firstInputController');
  });

  it('passes signals through both A2UI input helpers', async () => {
    const a2uiController = new AbortController();
    const formController = new AbortController();
    Object.defineProperties(window, {
      a2uiInputController: {
        configurable: true,
        value: a2uiController
      },
      formInputController: {
        configurable: true,
        value: formController
      }
    });
    const execution = evaluator.execute(
      'await Promise.allSettled([Jupyter.a2uiInput([{ version: "1.0", createSurface: { surfaceId: "form" } }], { signal: a2uiInputController.signal }), Jupyter.a2uiFormInput([{ name: "name" }], { signal: formInputController.signal })])',
      1,
      'execute-id',
      true
    );
    const requests = output.filter(
      (
        message
      ): message is Extract<RuntimeOutputMessage, { type: 'input_request' }> =>
        message.type === 'input_request'
    );
    expect(requests).toHaveLength(2);

    a2uiController.abort();
    formController.abort();

    expect(evaluator.replyInput(requests[0].requestId, 'late')).toBe(false);
    expect(evaluator.replyInput(requests[1].requestId, 'late')).toBe(false);
    expect((await execution).status).toBe('ok');
    Reflect.deleteProperty(window, 'a2uiInputController');
    Reflect.deleteProperty(window, 'formInputController');
  });

  it('registers a request before delivering it', async () => {
    evaluator.dispose();
    evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: window,
      onOutput: message => {
        if (message.type === 'input_request') {
          expect(evaluator.replyInput(message.requestId, 'immediate')).toBe(
            true
          );
        }
      }
    });
    const reply = await evaluator.execute(
      'await Jupyter.input("immediate")',
      1,
      'execute-id',
      true
    );
    expect(reply.status).toBe('ok');
  });

  it('correlates concurrent requests and supports interruption', async () => {
    const execution = evaluator.execute(
      'await Promise.all([Jupyter.input("one"), Jupyter.input("two")])',
      1,
      'execute-id',
      true
    );
    const requests = output.filter(
      (
        message
      ): message is Extract<RuntimeOutputMessage, { type: 'input_request' }> =>
        message.type === 'input_request'
    );
    expect(requests).toHaveLength(2);
    expect(requests[0].requestId).not.toBe(requests[1].requestId);
    expect(evaluator.replyInput(requests[1].requestId, 'second')).toBe(true);
    evaluator.cancelInputs('Execution interrupted');
    expect((await execution).status).toBe('error');
    expect(evaluator.replyInput(requests[0].requestId, 'late')).toBe(false);
  });

  it('rejects input if the remote output callback fails', async () => {
    const remote = createRemoteRuntimeApi(window);
    await remote.initialize({ baseUrl: '/' }, async message => {
      if (message.type === 'input_request') {
        throw new Error('Cannot send request');
      }
    }, jest.fn(async () => undefined), jest.fn());
    const reply = await remote.execute(
      'await Jupyter.input("broken")',
      1,
      'execute-id',
      true
    );
    expect(reply.status).toBe('error');
    await remote.dispose();
  });

  it('rejects pending input when the runtime is disposed', async () => {
    const execution = evaluator.execute(
      'await Jupyter.input("pending")',
      1,
      'execute-id',
      true
    );
    const request = output.find(message => message.type === 'input_request');
    expect(request).toBeDefined();
    evaluator.dispose();
    expect((await execution).status).toBe('error');
    if (request?.type === 'input_request') {
      expect(evaluator.replyInput(request.requestId, 'late')).toBe(false);
    }
  });
});
