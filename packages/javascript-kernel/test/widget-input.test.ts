// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  WidgetInputCancelled,
  WidgetInputError,
  createWidgetInputRequest,
  decodeWidgetInputReply
} from '../src/widget_input';
import { JavaScriptRuntimeEvaluator } from '../src/runtime_evaluator';
import { CommManager } from '../src/comm';
import { AnyWidget } from '../src/widgets';
import type { RuntimeOutputMessage } from '../src/runtime_protocol';
import { randomId } from '../src/random_id';
import fixtureJson from './fixtures/widget-input-v1.json';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fixture: any = fixtureJson;
const runs = (testCase: { skip?: string[] }) =>
  !testCase.skip?.includes('typescript');
const bytes = (value: string) =>
  [...value].reduce((size, char) => {
    const code = char.codePointAt(0)!;
    return size + (code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4);
  }, 0);

function withCrypto<T>(value: unknown, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value });
  try {
    return run();
  } finally {
    if (original) {
      Object.defineProperty(globalThis, 'crypto', original);
    } else {
      Reflect.deleteProperty(globalThis, 'crypto');
    }
  }
}

describe('JavaScript widget input', () => {
  it('creates an anywidget comm, displays it and returns a frontend snapshot', async () => {
    const outputs: RuntimeOutputMessage[] = [];
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => 'widget-comm-id' }
    });
    const evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: window,
      onOutput: message => {
        outputs.push(message);
      }
    });
    try {
      const execution = evaluator.execute(
        `const widget = new Jupyter.widgets.AnyWidget({
           _esm: "export default { render() {} }",
           value: 0
         });
         display(widget);
         const snapshot = await Jupyter.widgetInput(widget, { fields: ["value"] });
         [snapshot.value, widget.get("value")]`,
        1,
        'execute-id',
        true
      );
      const opened = outputs.find(message => message.type === 'comm_open');
      expect(opened).toMatchObject({
        type: 'comm_open',
        content: {
          comm_id: 'widget-comm-id',
          target_name: 'jupyter.widget',
          data: {
            state: {
              _model_name: 'AnyModel',
              _model_module: 'anywidget',
              _model_module_version: '~0.11.*',
              _view_name: 'AnyView',
              _view_module: 'anywidget',
              _esm: 'export default { render() {} }',
              value: 0
            }
          }
        },
        metadata: { version: '2.1.0' }
      });
      expect(outputs).toContainEqual(
        expect.objectContaining({
          type: 'display_data',
          bundle: expect.objectContaining({
            data: expect.objectContaining({
              'application/vnd.jupyter.widget-view+json':
                expect.objectContaining({ model_id: 'widget-comm-id' })
            })
          })
        })
      );
      const request = outputs.find(message => message.type === 'input_request');
      if (!request || request.type !== 'input_request') {
        throw new Error('Widget input request missing');
      }
      expect(request.content.prompt).toBe(
        'jupyterlite-widget-input:v1:' +
          '{"model_id":"widget-comm-id","fields":["value"],"prompt":"Submit widget input"}'
      );
      evaluator.replyInput(
        request.requestId,
        '{"status":"ok","state":{"value":2}}'
      );
      expect((await execution).status).toBe('ok');
      expect(outputs).toContainEqual(
        expect.objectContaining({
          type: 'execute_result',
          bundle: expect.objectContaining({
            data: expect.objectContaining({ 'application/json': [2, 0] })
          })
        })
      );
    } finally {
      evaluator.dispose();
      if (original) {
        Object.defineProperty(globalThis, 'crypto', original);
      } else {
        Reflect.deleteProperty(globalThis, 'crypto');
      }
    }
  });

  it('checks exact envelopes, duplicates, cancellation and frontend errors', () => {
    expect(
      decodeWidgetInputReply('{"status":"ok","state":{"value":2}}', ['value'])
    ).toEqual({
      value: 2
    });
    expect(() =>
      decodeWidgetInputReply('{"status":"cancelled"}', ['value'])
    ).toThrow(WidgetInputCancelled);
    expect(() =>
      decodeWidgetInputReply('{"status":"error","code":"model_unavailable"}', [
        'value'
      ])
    ).toThrow('model_unavailable');
    for (const raw of [
      '{"status":"ok","state":{"value":1,"\\u0076alue":2}}',
      '{"status":"ok","state":{"value":2},"extra":0}',
      '{"status":"ok","state":{"other":2}}',
      '{"status":"ok","state":{"value":"IPY_MODEL_x"}}',
      '{"status":"ok","state":{"value":9007199254740992}}',
      '{"status":"ok","state":{"value":"\\ud800"}}',
      '{"status":"error","code":"BAD"}',
      '{"status":"cancelled","extra":0}'
    ]) {
      expect(() => decodeWidgetInputReply(raw, ['value'])).toThrow(
        WidgetInputError
      );
    }
  });

  it('validates requested fields and the exact request byte limit', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    let id = 0;
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => `id-${++id}` }
    });
    const manager = new CommManager(() => {});
    class BoundAnyWidget extends AnyWidget {}
    BoundAnyWidget.setDefaultManager(manager);
    try {
      expect(() => new BoundAnyWidget({ value: 0 })).toThrow(TypeError);
      const widget = new BoundAnyWidget({
        _esm: 'export default {}',
        value: 0
      });
      for (const fields of [[], ['missing'], ['_esm'], ['value', 'value']]) {
        expect(() => createWidgetInputRequest(widget, fields, '')).toThrow(
          WidgetInputError
        );
      }
      expect(() =>
        createWidgetInputRequest(widget, ['value'], '\ud800')
      ).toThrow('Unicode');
      const base = createWidgetInputRequest(widget, ['value'], '');
      const limit = 8192 - base.length;
      expect(
        createWidgetInputRequest(widget, ['value'], 'a'.repeat(limit))
      ).toHaveLength(8192);
      expect(() =>
        createWidgetInputRequest(widget, ['value'], 'a'.repeat(limit + 1))
      ).toThrow('too large');
    } finally {
      manager.dispose();
      if (original) {
        Object.defineProperty(globalThis, 'crypto', original);
      } else {
        Reflect.deleteProperty(globalThis, 'crypto');
      }
    }
  });

  it('enforces the reply byte and nesting limits', () => {
    const valid =
      '{"status":"ok","state":{"value":"' + 'a'.repeat(65500) + '"}}';
    expect(decodeWidgetInputReply(valid, ['value']).value).toHaveLength(65500);
    expect(() =>
      decodeWidgetInputReply(
        valid.replace('a'.repeat(65500), 'a'.repeat(65536)),
        ['value']
      )
    ).toThrow('oversized');
    const nested = (depth: number) =>
      '{"status":"ok","state":{"value":' +
      '['.repeat(depth) +
      '0' +
      ']'.repeat(depth) +
      '}}';
    expect(() => decodeWidgetInputReply(nested(15), ['value'])).not.toThrow();
    expect(() => decodeWidgetInputReply(nested(16), ['value'])).toThrow(
      'deeply'
    );
  });
});

// Cases shared with the xeus-x, Python and R helpers.
describe('widget input v1 fixture', () => {
  it('builds requests and rejects references and binary state', () => {
    withCrypto({ randomUUID: () => 'model-1' }, () => {
      const manager = new CommManager(() => {});
      class BoundAnyWidget extends AnyWidget {}
      BoundAnyWidget.setDefaultManager(manager);
      try {
        const widget = new BoundAnyWidget({
          _esm: 'export default {}',
          ...fixture.state
        });
        for (const testCase of fixture.requests.filter(runs)) {
          const fields: string[] = testCase.fields;
          let prompt: string = testCase.prompt;
          if (testCase.pad_request_to !== undefined) {
            const base = createWidgetInputRequest(widget, fields, prompt);
            prompt += 'a'.repeat(testCase.pad_request_to - bytes(base));
          }
          if (testCase.error) {
            expect(() =>
              createWidgetInputRequest(widget, fields, prompt)
            ).toThrow(WidgetInputError);
            continue;
          }
          const request = createWidgetInputRequest(widget, fields, prompt);
          if (testCase.request !== undefined) {
            expect(request).toBe(
              testCase.request.replace('@MODEL_ID@', widget.commId)
            );
          }
          if (testCase.pad_request_to !== undefined) {
            expect(bytes(request)).toBe(testCase.pad_request_to);
          }
        }
        const binary = new BoundAnyWidget({
          _esm: 'export default {}',
          data: new Uint8Array([1])
        });
        expect(() => createWidgetInputRequest(binary, ['data'], '')).toThrow(
          'binary buffers'
        );
      } finally {
        manager.dispose();
      }
    });
  });

  it('decodes replies', () => {
    for (const testCase of fixture.replies.filter(runs)) {
      let raw: string = testCase.raw;
      if (testCase.pad_reply_to !== undefined) {
        const fill = testCase.pad_reply_to - bytes(raw) + '@PAD@'.length;
        raw = raw.replace('@PAD@', 'a'.repeat(fill));
      }
      const fields: string[] = testCase.fields ?? ['value'];
      const kind: string = testCase.kind ?? 'ok';
      let outcome = 'ok';
      let state: unknown;
      try {
        state = decodeWidgetInputReply(raw, fields);
      } catch (error) {
        outcome =
          error instanceof WidgetInputCancelled
            ? 'cancelled'
            : error instanceof WidgetInputError
              ? 'error'
              : 'unexpected';
      }
      expect([testCase.name, outcome]).toEqual([testCase.name, kind]);
      if (testCase.state !== undefined) {
        expect([testCase.name, state]).toEqual([testCase.name, testCase.state]);
      }
    }
  });
});

describe('randomId', () => {
  it('falls back when crypto.randomUUID is unavailable', () => {
    withCrypto({}, () => {
      expect(randomId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    });
  });
});
