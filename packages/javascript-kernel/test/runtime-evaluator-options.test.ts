// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { JavaScriptRuntimeEvaluator } from '../src/runtime_evaluator';

const INPUT_MEMBERS = [
  'input',
  'widgetInput',
  'WidgetInputError',
  'WidgetInputCancelled',
  'a2uiInput',
  'a2ui_input',
  'a2uiForm',
  'a2ui_form',
  'a2uiFormInput',
  'a2ui_form_input',
  'A2uiInputError',
  'A2uiInputCancelled'
];

describe('JavaScriptRuntimeEvaluator skipInputAndDisplayGlobals', () => {
  it('installs display and input members by default', () => {
    const scope: Record<string, any> = {};
    const evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: scope,
      onOutput: () => undefined
    });

    expect(typeof scope.display).toBe('function');
    for (const name of INPUT_MEMBERS) {
      expect(scope.Jupyter[name]).toBeDefined();
    }

    evaluator.dispose();
  });

  it('leaves display and input members to the host when skipped', () => {
    const scope: Record<string, any> = {};
    const evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: scope,
      onOutput: () => undefined,
      skipInputAndDisplayGlobals: true
    });

    expect(scope.display).toBeUndefined();
    for (const name of INPUT_MEMBERS) {
      expect(scope.Jupyter[name]).toBeUndefined();
    }
    expect(scope.Jupyter.comm).toBeDefined();
    expect(scope.Jupyter.widgets).toBeDefined();

    evaluator.dispose();
  });

  it('does not remove host-owned display or Jupyter input on dispose', () => {
    const hostDisplay = jest.fn();
    const hostInput = jest.fn();
    const scope: Record<string, any> = {
      display: hostDisplay,
      Jupyter: { input: hostInput }
    };
    const evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: scope,
      onOutput: () => undefined,
      skipInputAndDisplayGlobals: true
    });

    evaluator.dispose();

    expect(scope.display).toBe(hostDisplay);
    expect(scope.Jupyter.input).toBe(hostInput);
  });
});

describe('JavaScriptRuntimeEvaluator skipCommGlobal', () => {
  it('omits Jupyter.comm and Jupyter.widgets when skipped', () => {
    const scope: Record<string, any> = {};
    const evaluator = new JavaScriptRuntimeEvaluator({
      globalScope: scope,
      onOutput: () => undefined,
      skipCommGlobal: true
    });

    expect(scope.Jupyter.comm).toBeUndefined();
    expect(scope.Jupyter.widgets).toBeUndefined();
    expect(typeof scope.display).toBe('function');
    expect(typeof scope.Jupyter.input).toBe('function');

    evaluator.dispose();
  });
});
