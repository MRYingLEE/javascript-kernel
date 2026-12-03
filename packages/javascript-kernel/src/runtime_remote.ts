// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { JavaScriptRuntimeEvaluator } from './runtime_evaluator';
import type { JavaScriptExecutor } from './executor';
import type {
  IRemoteRuntimeApi,
  RuntimeHostCall,
  RuntimeHostCallCancel,
  RuntimeOutputMessage
} from './runtime_protocol';

/**
 * Create a Comlink runtime API bound to the provided global scope.
 */
export function createRemoteRuntimeApi(
  globalScope: Record<string, any>,
  executor?: JavaScriptExecutor
): IRemoteRuntimeApi {
  let evaluator: JavaScriptRuntimeEvaluator | null = null;
  let hostApi: { call: RuntimeHostApi['call'] } | null = null;
  let previousHostApi: PropertyDescriptor | undefined;

  const restoreHostApi = (): void => {
    if (hostApi && globalScope.JupyterKernelHost === hostApi) {
      if (previousHostApi) {
        Object.defineProperty(globalScope, 'JupyterKernelHost', previousHostApi);
      } else {
        delete globalScope.JupyterKernelHost;
      }
    }
    hostApi = null;
    previousHostApi = undefined;
  };

  const ensureEvaluator = (): JavaScriptRuntimeEvaluator => {
    if (!evaluator) {
      throw new Error('Runtime is not initialized');
    }
    return evaluator;
  };

  const emitOutput = (
    callback: Parameters<IRemoteRuntimeApi['initialize']>[1],
    message: RuntimeOutputMessage
  ): void => {
    void Promise.resolve(callback(makeCloneSafe(message))).catch(() => {
      // Ignore output callback failures so execution replies can still resolve.
    });
  };

  return {
    async initialize(
      options: Parameters<IRemoteRuntimeApi['initialize']>[0],
      onOutput: Parameters<IRemoteRuntimeApi['initialize']>[1],
      onHostCall: RuntimeHostCall,
      onHostCallCancel: RuntimeHostCallCancel
    ): Promise<void> {
      if (typeof options.baseUrl !== 'string') {
        throw new Error('Runtime baseUrl is required');
      }
      restoreHostApi();
      evaluator?.dispose();
      evaluator = new JavaScriptRuntimeEvaluator({
        globalScope,
        executor,
        onOutput: message => {
          if (
            message.type === 'input_request' ||
            message.type === 'input_aborted'
          ) {
            return Promise.resolve(onOutput(makeCloneSafe(message)));
          }
          emitOutput(onOutput, message);
        }
      });
      previousHostApi = Object.getOwnPropertyDescriptor(
        globalScope,
        'JupyterKernelHost'
      );
      hostApi = {
        call: async (hostId, method, args, signal) =>
          callHost(onHostCall, onHostCallCancel, hostId, method, args, signal)
      };
      Object.defineProperty(globalScope, 'JupyterKernelHost', {
        configurable: true,
        enumerable: false,
        writable: false,
        value: hostApi
      });
    },

    async execute(
      code: string,
      executionCount: number,
      parentMessageId?: string,
      allowStdin?: boolean
    ) {
      return ensureEvaluator().execute(
        code,
        executionCount,
        parentMessageId,
        allowStdin
      );
    },

    async replyInput(requestId: string, value: string): Promise<boolean> {
      return ensureEvaluator().replyInput(requestId, value);
    },

    async cancelInput(requestId: string, reason: string): Promise<boolean> {
      return ensureEvaluator().cancelInput(requestId, reason);
    },

    async cancelInputs(reason: string): Promise<void> {
      ensureEvaluator().cancelInputs(reason);
    },

    async preloadModule(moduleName: string): Promise<void> {
      await ensureEvaluator().preloadModule(moduleName);
    },

    async registerCommTarget(
      targetName: string,
      moduleName: string,
      exportName?: string
    ): Promise<void> {
      await ensureEvaluator().registerCommTarget(
        targetName,
        moduleName,
        exportName
      );
    },

    async unregisterCommTarget(targetName: string): Promise<void> {
      ensureEvaluator().unregisterCommTarget(targetName);
    },

    async complete(code: string, cursorPos: number) {
      return ensureEvaluator().complete(code, cursorPos);
    },

    async inspect(
      code: string,
      cursorPos: number,
      detailLevel: Parameters<IRemoteRuntimeApi['inspect']>[2]
    ) {
      return ensureEvaluator().inspect(code, cursorPos, detailLevel);
    },

    async isComplete(code: string) {
      return ensureEvaluator().isComplete(code);
    },

    async handleCommOpen(
      commId: string,
      targetName: string,
      data: Record<string, unknown>,
      buffers?: ArrayBuffer[],
      parentMessageId?: string
    ): Promise<void> {
      ensureEvaluator().handleCommOpen(
        commId,
        targetName,
        data,
        buffers,
        parentMessageId
      );
    },

    async handleCommMsg(
      commId: string,
      data: Record<string, unknown>,
      buffers?: ArrayBuffer[],
      parentMessageId?: string
    ): Promise<void> {
      ensureEvaluator().handleCommMsg(commId, data, buffers, parentMessageId);
    },

    async handleCommClose(
      commId: string,
      data: Record<string, unknown>,
      buffers?: ArrayBuffer[],
      parentMessageId?: string
    ): Promise<void> {
      ensureEvaluator().handleCommClose(commId, data, buffers, parentMessageId);
    },

    async dispose(): Promise<void> {
      evaluator?.dispose();
      evaluator = null;
      restoreHostApi();
    }
  };
}

interface RuntimeHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal
  ): Promise<unknown>;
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

/**
 * Make outbound payload clone-safe for Comlink transport.
 */
function makeCloneSafe<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // fall through to sanitization
    }
  }

  return sanitize(value, new WeakSet<object>(), 0) as T;
}

/**
 * Convert unsupported values (functions, cyclic objects) to plain data.
 */
function sanitize(value: any, seen: WeakSet<object>, depth: number): any {
  if (value === null || value === undefined) {
    return value;
  }

  if (depth > 8) {
    return '[Truncated]';
  }

  const valueType = typeof value;
  if (
    valueType === 'string' ||
    valueType === 'number' ||
    valueType === 'boolean'
  ) {
    return value;
  }
  if (valueType === 'bigint') {
    return value.toString();
  }
  if (valueType === 'symbol' || valueType === 'function') {
    return String(value);
  }

  if (value instanceof ArrayBuffer) {
    return value;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack
    };
  }

  if (Array.isArray(value)) {
    return value.map(item => sanitize(item, seen, depth + 1));
  }

  if (valueType === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);

    const output: Record<string, any> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = sanitize(item, seen, depth + 1);
    }

    seen.delete(value);
    return output;
  }

  return String(value);
}
