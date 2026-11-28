// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { createRemoteRuntimeApi } from '../src/runtime_remote';

interface IRuntimeHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal
  ): Promise<unknown>;
}

describe('JavaScript kernel host calls', () => {
  let originalCrypto: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { randomUUID: () => 'host-call-id' }
    });
  });

  afterEach(() => {
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      Reflect.deleteProperty(globalThis, 'crypto');
    }
  });

  it('routes calls to the host and restores the runtime global on disposal', async () => {
    const previous = { call: () => 'previous' };
    const scope: Record<string, unknown> = { JupyterKernelHost: previous };
    const api = createRemoteRuntimeApi(scope);
    const onHostCall = jest.fn(async () => ({ value: 'ok' }));
    const onHostCallCancel = jest.fn();

    await api.initialize(
      { baseUrl: 'https://example.test/' },
      jest.fn(),
      onHostCall,
      onHostCallCancel
    );

    const hostApi = scope.JupyterKernelHost as IRuntimeHostApi;
    await expect(
      hostApi.call('jupyter-host', 'file.stat', { path: '/drive' })
    ).resolves.toEqual({ value: 'ok' });
    expect(onHostCall).toHaveBeenCalledWith(
      'host-call-id',
      'jupyter-host',
      'file.stat',
      { path: '/drive' }
    );

    await api.dispose();
    expect(scope.JupyterKernelHost).toBe(previous);
  });

  it('forwards AbortSignal cancellation and rejects the pending call', async () => {
    const scope: Record<string, unknown> = {};
    const api = createRemoteRuntimeApi(scope);
    const onHostCall = jest.fn(
      () => new Promise<never>(() => {})
    );
    const onHostCallCancel = jest.fn();
    await api.initialize(
      { baseUrl: 'https://example.test/' },
      jest.fn(),
      onHostCall,
      onHostCallCancel
    );

    const controller = new AbortController();
    const call = (scope.JupyterKernelHost as IRuntimeHostApi).call(
      'jupyter-host',
      'shell.exec',
      { command: 'sleep 10' },
      controller.signal
    );
    controller.abort();

    await expect(call).rejects.toThrow('Host call aborted');
    expect(onHostCallCancel).toHaveBeenCalledWith('host-call-id');
    await api.dispose();
  });
});
