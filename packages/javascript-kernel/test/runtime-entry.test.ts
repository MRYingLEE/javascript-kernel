// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * The runtime entry must not load Comlink, the JupyterLite services package,
 * or the kernel (BaseKernel). Each of those is replaced with a module that
 * throws on load, so any transitive import fails the test.
 */
describe('runtime-only entry', () => {
  const forbidden = ['comlink', '@jupyterlite/services'];

  beforeEach(() => {
    jest.resetModules();
    for (const name of forbidden) {
      jest.doMock(name, () => {
        throw new Error(`${name} must not load from the runtime entry`);
      });
    }
  });

  afterEach(() => {
    for (const name of forbidden) {
      jest.dontMock(name);
    }
  });

  it('loads and exposes the runtime surface', () => {
    jest.isolateModules(() => {
      const runtime =
        jest.requireActual<typeof import('../src/runtime')>('../src/runtime');

      expect(runtime.JavaScriptRuntimeEvaluator).toBeDefined();
      expect(runtime.JavaScriptExecutor).toBeDefined();
      expect(runtime.installRuntimeHostApi).toBeDefined();
      expect(runtime.createWidgetInputRequest).toBeDefined();
      expect(runtime.decodeA2uiInputReply).toBeDefined();
    });
  });

  it('does not expose the kernel or the Comlink transport', () => {
    jest.isolateModules(() => {
      const runtime =
        jest.requireActual<Record<string, unknown>>('../src/runtime');

      expect(runtime).not.toHaveProperty('JavaScriptKernel');
      expect(runtime).not.toHaveProperty('createRemoteRuntimeApi');
    });
  });
});
