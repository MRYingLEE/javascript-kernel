// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type {
  RuntimeHostCall,
  RuntimeHostCallCancel
} from './runtime_protocol';

/**
 * The object exposed to runtime code as `JupyterKernelHost`.
 */
export interface IRuntimeHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal
  ): Promise<unknown>;
}

/**
 * Install `JupyterKernelHost` on a global scope without any transport.
 *
 * Host calls are forwarded through `onHostCall`; aborting a call invokes
 * `onHostCallCancel` with the request id. Returns an uninstall function that
 * removes the host API and restores the previous descriptor, if any. The
 * uninstall is a no-op when the global was replaced after installation.
 */
export function installRuntimeHostApi(
  globalScope: Record<string, any>,
  onHostCall: RuntimeHostCall,
  onHostCallCancel: RuntimeHostCallCancel
): () => void {
  const previous = Object.getOwnPropertyDescriptor(
    globalScope,
    'JupyterKernelHost'
  );
  const hostApi: IRuntimeHostApi = {
    call: async (hostId, method, args, signal) =>
      callHost(onHostCall, onHostCallCancel, hostId, method, args, signal)
  };
  Object.defineProperty(globalScope, 'JupyterKernelHost', {
    configurable: true,
    enumerable: false,
    writable: false,
    value: hostApi
  });

  return () => {
    if (globalScope.JupyterKernelHost !== hostApi) {
      return;
    }
    if (previous) {
      Object.defineProperty(globalScope, 'JupyterKernelHost', previous);
    } else {
      delete globalScope.JupyterKernelHost;
    }
  };
}

async function callHost(
  onHostCall: RuntimeHostCall,
  onHostCallCancel: RuntimeHostCallCancel,
  hostId: string,
  method: string,
  args: unknown,
  signal?: AbortSignal
): Promise<unknown> {
  if (!hostId || !method) {
    throw new Error('A host id and method are required');
  }
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Host call aborted');
  }
  const requestId = crypto.randomUUID();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (!signal) {
      return;
    }
    onAbort = () => {
      onHostCallCancel(requestId);
      reject(signal.reason ?? new Error('Host call aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
  try {
    return await Promise.race([
      onHostCall(requestId, hostId, method, args),
      aborted
    ]);
  } finally {
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
