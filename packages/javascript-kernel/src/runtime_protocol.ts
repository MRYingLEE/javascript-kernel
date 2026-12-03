// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { KernelMessage } from '@jupyterlab/services';
import type { IWorkerKernel } from '@jupyterlite/services';

/**
 * Supported runtime backends for the JavaScript kernel.
 */
export type RuntimeMode = 'iframe' | 'worker';

/**
 * Output messages emitted by runtime backends.
 */
export type RuntimeOutputMessage =
  | {
      type: 'stream';
      bundle: KernelMessage.IStreamMsg['content'];
    }
  | {
      type: 'input_request';
      requestId: string;
      parentMessageId: string;
      content: KernelMessage.IInputRequestMsg['content'];
    }
  | {
      type: 'input_aborted';
      requestId: string;
      parentMessageId: string;
    }
  | {
      type: 'display_data';
      bundle: KernelMessage.IDisplayDataMsg['content'];
    }
  | {
      type: 'update_display_data';
      bundle: KernelMessage.IUpdateDisplayDataMsg['content'];
    }
  | {
      type: 'clear_output';
      bundle: KernelMessage.IClearOutputMsg['content'];
    }
  | {
      type: 'execute_result';
      bundle: KernelMessage.IExecuteResultMsg['content'];
    }
  | {
      type: 'execute_error';
      bundle: KernelMessage.IReplyErrorContent;
    }
  | {
      type: 'comm_open';
      content: {
        comm_id: string;
        target_name: string;
        data: Record<string, unknown>;
        target_module?: string;
      };
      metadata?: Record<string, unknown>;
      buffers?: ArrayBuffer[];
    }
  | {
      type: 'comm_msg';
      content: {
        comm_id: string;
        data: Record<string, unknown>;
      };
      metadata?: Record<string, unknown>;
      buffers?: ArrayBuffer[];
    }
  | {
      type: 'comm_close';
      content: {
        comm_id: string;
        data: Record<string, unknown>;
      };
      metadata?: Record<string, unknown>;
      buffers?: ArrayBuffer[];
    };

/**
 * Callback invoked when a runtime emits output.
 */
export type RuntimeOutputHandler = (
  message: RuntimeOutputMessage
) => void | Promise<void>;

/**
 * Output callback passed across Comlink endpoints.
 */
export type RuntimeOutputCallback = (
  message: RuntimeOutputMessage
) => void | Promise<void>;

/**
 * Host calls made by code running in the iframe or worker runtime.
 */
export type RuntimeHostCall = (
  requestId: string,
  hostId: string,
  method: string,
  args: unknown
) => Promise<unknown>;

/**
 * Cancels a host call previously started by the runtime.
 */
export type RuntimeHostCallCancel = (requestId: string) => void;

/**
 * Runtime API exposed from iframe and worker contexts over Comlink.
 */
export interface IRemoteRuntimeApi {
  initialize(
    options: IWorkerKernel.IOptions,
    onOutput: RuntimeOutputCallback,
    onHostCall: RuntimeHostCall,
    onHostCallCancel: RuntimeHostCallCancel
  ): Promise<void>;
  execute(
    code: string,
    executionCount: number,
    parentMessageId?: string,
    allowStdin?: boolean
  ): Promise<KernelMessage.IExecuteReplyMsg['content']>;
  replyInput(requestId: string, value: string): Promise<boolean>;
  cancelInput(requestId: string, reason: string): Promise<boolean>;
  cancelInputs(reason: string): Promise<void>;
  preloadModule(moduleName: string): Promise<void>;
  registerCommTarget(
    targetName: string,
    moduleName: string,
    exportName?: string
  ): Promise<void>;
  unregisterCommTarget(targetName: string): Promise<void>;
  complete(
    code: string,
    cursorPos: number
  ): Promise<KernelMessage.ICompleteReplyMsg['content']>;
  inspect(
    code: string,
    cursorPos: number,
    detailLevel: KernelMessage.IInspectRequestMsg['content']['detail_level']
  ): Promise<KernelMessage.IInspectReplyMsg['content']>;
  isComplete(
    code: string
  ): Promise<KernelMessage.IIsCompleteReplyMsg['content']>;
  handleCommOpen(
    commId: string,
    targetName: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): Promise<void>;
  handleCommMsg(
    commId: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): Promise<void>;
  handleCommClose(
    commId: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): Promise<void>;
  dispose(): Promise<void>;
}
