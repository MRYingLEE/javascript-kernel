// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { KernelMessage } from '@jupyterlab/services';
import { JavaScriptExecutor } from './executor';
import { normalizeError } from './errors';
import { randomId } from './random_id';
import { CommManager } from './comm';
import type { CommTargetHandler } from './comm';
import type { RuntimeOutputHandler } from './runtime_protocol';
import { Widget, createWidgetClasses } from './widgets';
import {
  WidgetInputCancelled,
  WidgetInputError,
  createWidgetInputRequest,
  decodeWidgetInputReply
} from './widget_input';
import {
  A2uiFormInputOptions,
  A2uiInputCancelled,
  A2uiInputError,
  a2uiForm,
  createA2uiFormInputRequest,
  createA2uiInputRequest,
  decodeA2uiFormInputReply,
  decodeA2uiInputReply
} from './a2ui_input';

/**
 * Shared execution logic for iframe and worker runtime backends.
 */
export class JavaScriptRuntimeEvaluator {
  /**
   * Instantiate a runtime evaluator.
   */
  constructor(options: JavaScriptRuntimeEvaluator.IOptions) {
    this._globalScope = options.globalScope;
    this._onOutput = options.onOutput;
    this._executor =
      options.executor ?? new JavaScriptExecutor(options.globalScope);
    this._skipInputAndDisplayGlobals =
      options.skipInputAndDisplayGlobals ?? false;
    this._skipCommGlobal = options.skipCommGlobal ?? false;

    this._commManager = new CommManager(options.onOutput);
    this._setupWidgets();
    this._setupJupyterGlobal();
    if (!this._skipInputAndDisplayGlobals) {
      this._setupDisplay();
    }
    this._setupConsoleOverrides();
  }

  /**
   * Dispose the evaluator and restore patched globals where possible.
   */
  dispose(): void {
    this.cancelInputs('Runtime disposed');
    this._restoreConsoleOverrides();
    this._restoreDisplay();
    this._restoreWidgets();
    this._restoreJupyterGlobal();
    this._commManager.dispose();
  }

  /**
   * The runtime global scope.
   */
  get globalScope(): Record<string, any> {
    return this._globalScope;
  }

  /**
   * The executor used by the evaluator.
   */
  get executor(): JavaScriptExecutor {
    return this._executor;
  }

  /**
   * Execute user code in the configured runtime global scope.
   */
  async execute(
    code: string,
    executionCount: number,
    parentMessageId?: string,
    allowStdin = false
  ): Promise<KernelMessage.IExecuteReplyMsg['content']> {
    if (this._executionActive) {
      return this._emitError(
        executionCount,
        new Error('Concurrent execution is not supported'),
        false
      );
    }
    this._executionActive = true;
    this._inputContext = { parentMessageId, allowStdin };
    try {
      return await this._withParentMessageId(parentMessageId, async () => {
        // Parse-time errors are syntax errors, so show only `Name: message`.
        let asyncFunction: () => Promise<any>;
        let withReturn: boolean;
        try {
          const parsed = this._executor.makeAsyncFromCode(code);
          asyncFunction = parsed.asyncFunction;
          withReturn = parsed.withReturn;
        } catch (error) {
          const normalized = normalizeError(error);
          return this._emitError(executionCount, normalized, false);
        }

        // Runtime errors may include useful eval frames from user code.
        try {
          const resultPromise = this._evalFunc(asyncFunction);

          if (withReturn) {
            const result = await resultPromise;

            if (result !== undefined) {
              if (result instanceof Widget) {
                this._commManager.displayWidget(result.commId);
              } else {
                const data = this._executor.getMimeBundle(result);
                this._onOutput({
                  type: 'execute_result',
                  bundle: {
                    execution_count: executionCount,
                    data,
                    metadata: {}
                  }
                });
              }
            }
          } else {
            await resultPromise;
          }

          return {
            status: 'ok',
            execution_count: executionCount,
            user_expressions: {}
          };
        } catch (error) {
          const normalized = normalizeError(error);
          return this._emitError(executionCount, normalized, true);
        }
      });
    } finally {
      this.cancelInputs('Execution finished');
      this._inputContext = null;
      this._executionActive = false;
    }
  }

  /** Resolve one pending input request. */
  replyInput(requestId: string, value: string): boolean {
    const pending = this._pendingInputs.get(requestId);
    if (!pending) {
      return false;
    }
    this._pendingInputs.delete(requestId);
    pending.resolve(value);
    return true;
  }

  /** Reject one pending input request. */
  cancelInput(requestId: string, reason: string): boolean {
    const pending = this._pendingInputs.get(requestId);
    if (!pending) {
      return false;
    }
    this._pendingInputs.delete(requestId);
    pending.reject(new Error(reason));
    return true;
  }

  /** Reject all pending requests when execution or the runtime ends. */
  cancelInputs(reason: string): void {
    for (const requestId of this._pendingInputs.keys()) {
      this.cancelInput(requestId, reason);
    }
  }

  private _requestInput(
    prompt = '',
    password = false,
    signal?: AbortSignal
  ): Promise<string> {
    if (typeof prompt !== 'string' || typeof password !== 'boolean') {
      return Promise.reject(
        new TypeError('Invalid input prompt or password flag')
      );
    }
    const context = this._inputContext;
    if (!context?.allowStdin || !context.parentMessageId) {
      const error = new Error('Stdin is not allowed for this execution');
      error.name = 'InputUnavailableError';
      return Promise.reject(error);
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new Error('Input request aborted')
      );
    }
    const parentMessageId = context.parentMessageId;
    const requestId = randomId();
    return new Promise<string>((resolve, reject) => {
      const onAbort = async () => {
        if (this.cancelInput(requestId, 'aborted')) {
          try {
            await this._onOutput({
              type: 'input_aborted',
              requestId,
              parentMessageId
            });
          } catch (error) {
            console.error(
              '[javascript-kernel] Could not notify input abort:',
              error
            );
          }
        }
      };
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onOutputError = (error: unknown) => {
        if (this._pendingInputs.delete(requestId)) {
          cleanup();
          reject(error);
        }
      };
      this._pendingInputs.set(requestId, {
        resolve: value => {
          cleanup();
          resolve(value);
        },
        reject: error => {
          cleanup();
          reject(error);
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        void onAbort();
      }
      if (!this._pendingInputs.has(requestId)) {
        return;
      }
      try {
        Promise.resolve(
          this._onOutput({
            type: 'input_request',
            requestId,
            parentMessageId,
            content: { prompt, password }
          })
        ).catch(onOutputError);
      } catch (error) {
        onOutputError(error);
      }
    });
  }

  /**
   * Complete code at the given cursor position.
   */
  complete(
    code: string,
    cursorPos: number
  ): KernelMessage.ICompleteReplyMsg['content'] {
    const result = this._executor.completeRequest(code, cursorPos);

    return {
      matches: result.matches,
      cursor_start: result.cursorStart,
      cursor_end: result.cursorEnd || cursorPos,
      metadata: {},
      status: 'ok'
    };
  }

  /**
   * Inspect symbol information at the given cursor position.
   */
  inspect(
    code: string,
    cursorPos: number,
    detailLevel: KernelMessage.IInspectRequestMsg['content']['detail_level']
  ): KernelMessage.IInspectReplyMsg['content'] {
    return this._executor.inspect(code, cursorPos, detailLevel);
  }

  /**
   * Check whether the provided code is complete.
   */
  isComplete(code: string): KernelMessage.IIsCompleteReplyMsg['content'] {
    return this._executor.isComplete(code);
  }

  /**
   * The comm manager instance.
   */
  get commManager(): CommManager {
    return this._commManager;
  }

  /**
   * Preload a module in the runtime scope.
   */
  async preloadModule(moduleName: string): Promise<void> {
    await this._executor.importModule(moduleName);
  }

  /**
   * Register a comm target handler exported by a runtime module.
   */
  async registerCommTarget(
    targetName: string,
    moduleName: string,
    exportName = 'default'
  ): Promise<void> {
    if (this._commManager.hasTarget(targetName)) {
      throw new Error(`Comm target ${targetName} is already registered`);
    }

    const moduleExports = await this._executor.importModule(moduleName);
    const handler = moduleExports[exportName];
    if (typeof handler !== 'function') {
      throw new TypeError(
        `Comm target ${targetName} must export a handler function`
      );
    }
    this._commManager.registerTarget(targetName, handler as CommTargetHandler);
  }

  /**
   * Remove a comm target handler registration.
   */
  unregisterCommTarget(targetName: string): void {
    this._commManager.unregisterTarget(targetName);
  }

  /**
   * Handle a comm_open message from the frontend.
   */
  handleCommOpen(
    commId: string,
    targetName: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): void {
    void this._withParentMessageId(parentMessageId, async () => {
      this._commManager.handleCommOpen(commId, targetName, data, buffers);
    });
  }

  /**
   * Handle a comm_msg message from the frontend.
   */
  handleCommMsg(
    commId: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): void {
    void this._withParentMessageId(parentMessageId, async () => {
      this._commManager.handleCommMsg(commId, data, buffers);
    });
  }

  /**
   * Handle a comm_close message from the frontend.
   */
  handleCommClose(
    commId: string,
    data: Record<string, unknown>,
    buffers?: ArrayBuffer[],
    parentMessageId?: string
  ): void {
    void this._withParentMessageId(parentMessageId, async () => {
      this._commManager.handleCommClose(commId, data, buffers);
    });
  }

  /**
   * Evaluate an async function within the configured global scope.
   */
  private _evalFunc(asyncFunc: () => Promise<any>): Promise<any> {
    return asyncFunc.call(this._globalScope);
  }

  /**
   * Set the active parent message ID while invoking runtime code.
   */
  private async _withParentMessageId<T>(
    parentMessageId: string | undefined,
    callback: () => Promise<T> | T
  ): Promise<T> {
    const previousMessageId = this._commManager.getCurrentMessageId();
    this._commManager.setCurrentMessageId(parentMessageId ?? null);
    try {
      return await callback();
    } finally {
      this._commManager.setCurrentMessageId(previousMessageId);
    }
  }

  /**
   * Build and emit an execute error reply.
   */
  private _emitError(
    executionCount: number,
    error: Error,
    includeStack: boolean
  ): KernelMessage.IExecuteReplyMsg['content'] {
    const traceback = includeStack
      ? this._executor.cleanStackTrace(error)
      : `${error.name}: ${error.message}`;

    const content: KernelMessage.IReplyErrorContent = {
      status: 'error',
      ename: error.name || 'Error',
      evalue: error.message || '',
      traceback: [traceback]
    };

    this._onOutput({
      type: 'execute_error',
      bundle: content
    });

    return {
      ...content,
      execution_count: executionCount
    };
  }

  /**
   * Patch console methods in runtime scope to emit Jupyter stream messages.
   */
  private _setupConsoleOverrides(): void {
    const scopeConsole = this._globalScope.console as Console | undefined;
    if (!scopeConsole) {
      return;
    }

    this._originalConsole = {
      log: scopeConsole.log,
      info: scopeConsole.info,
      error: scopeConsole.error,
      warn: scopeConsole.warn,
      debug: scopeConsole.debug,
      dir: scopeConsole.dir,
      trace: scopeConsole.trace,
      table: scopeConsole.table
    };

    const toText = (args: any[]) => {
      const text = args
        .map(arg => {
          if (typeof arg === 'string') {
            return arg;
          }

          try {
            if (typeof arg === 'object' && arg !== null) {
              const bundle = this._executor.getMimeBundle(arg);
              const plain = bundle['text/plain'];
              if (typeof plain === 'string') {
                return plain;
              }
            }
            return String(arg);
          } catch {
            return '[Unprintable value]';
          }
        })
        .join(' ');

      return `${text}\n`;
    };

    scopeConsole.log = (...args: any[]) => {
      this._onOutput({
        type: 'stream',
        bundle: { name: 'stdout', text: toText(args) }
      });
    };

    scopeConsole.info = scopeConsole.log;

    scopeConsole.error = (...args: any[]) => {
      this._onOutput({
        type: 'stream',
        bundle: { name: 'stderr', text: toText(args) }
      });
    };

    scopeConsole.warn = scopeConsole.error;

    scopeConsole.debug = scopeConsole.log;
    scopeConsole.dir = scopeConsole.log;
    scopeConsole.trace = scopeConsole.log;
    scopeConsole.table = scopeConsole.log;

    if ('onerror' in this._globalScope) {
      this._originalOnError = this._globalScope.onerror;
      this._globalScope.onerror = (message: any) => {
        scopeConsole.error(message);
        return false;
      };
    }
  }

  /**
   * Restore original console methods if they were patched.
   */
  private _restoreConsoleOverrides(): void {
    if (!this._originalConsole) {
      return;
    }

    const scopeConsole = this._globalScope.console as Console | undefined;
    if (scopeConsole) {
      scopeConsole.log = this._originalConsole.log;
      scopeConsole.info = this._originalConsole.info;
      scopeConsole.error = this._originalConsole.error;
      scopeConsole.warn = this._originalConsole.warn;
      scopeConsole.debug = this._originalConsole.debug;
      scopeConsole.dir = this._originalConsole.dir;
      scopeConsole.trace = this._originalConsole.trace;
      scopeConsole.table = this._originalConsole.table;
    }

    if ('onerror' in this._globalScope) {
      this._globalScope.onerror = this._originalOnError;
    }

    this._originalConsole = null;
    this._originalOnError = undefined;
  }

  /**
   * Install display() helper in runtime scope.
   */
  private _setupDisplay(): void {
    this._previousDisplay = this._globalScope.display;

    this._globalScope.display = (obj: any, metadata?: Record<string, any>) => {
      if (obj instanceof Widget) {
        this._commManager.displayWidget(obj.commId);
        return;
      }

      const data = this._executor.getMimeBundle(obj);

      this._onOutput({
        type: 'display_data',
        bundle: {
          data,
          metadata: metadata ?? {},
          transient: {}
        }
      });
    };
  }

  /**
   * Restore previous display binding.
   */
  private _restoreDisplay(): void {
    if (this._skipInputAndDisplayGlobals) {
      return;
    }
    if (this._previousDisplay === undefined) {
      delete this._globalScope.display;
      return;
    }

    this._globalScope.display = this._previousDisplay;
  }

  /**
   * Create runtime-local widget classes.
   */
  private _setupWidgets(): void {
    this._widgetClasses = createWidgetClasses(this._commManager);
  }

  /**
   * Clear runtime-local widget classes.
   */
  private _restoreWidgets(): void {
    this._widgetClasses = null;
  }

  /**
   * Install Jupyter.comm in runtime scope.
   */
  private _setupJupyterGlobal(): void {
    this._previousJupyter = this._globalScope.Jupyter;
    const previousJupyter =
      typeof this._previousJupyter === 'object' &&
      this._previousJupyter !== null
        ? this._previousJupyter
        : {};
    const jupyter: Record<string, unknown> = { ...previousJupyter };
    if (!this._skipCommGlobal) {
      Object.assign(jupyter, {
        comm: this._commManager,
        widgets: this._widgetClasses ?? {}
      });
    }
    if (!this._skipInputAndDisplayGlobals) {
      Object.assign(jupyter, {
        input: (
          prompt?: string,
          password?: boolean,
          options?: { signal?: AbortSignal }
        ) => this._requestInput(prompt, password, options?.signal),
        widgetInput: async (
          widget: Widget,
          options: { fields: string[]; prompt?: string }
        ) => {
          if (
            !(widget instanceof Widget) ||
            this._commManager.getWidget(widget.commId) !== widget ||
            !options ||
            typeof options !== 'object' ||
            !Array.isArray(options.fields)
          ) {
            throw new WidgetInputError(
              'Invalid widget or widget input options'
            );
          }
          const fields = [...options.fields];
          const request = createWidgetInputRequest(
            widget,
            fields,
            options.prompt === undefined
              ? 'Submit widget input'
              : options.prompt
          );
          const reply = await this._requestInput(request);
          return decodeWidgetInputReply(reply, fields);
        },
        WidgetInputError,
        WidgetInputCancelled,
        a2uiInput: this._a2uiInput,
        a2ui_input: this._a2uiInput,
        a2uiForm,
        a2ui_form: a2uiForm,
        a2uiFormInput: this._a2uiFormInput,
        a2ui_form_input: this._a2uiFormInput,
        A2uiInputError,
        A2uiInputCancelled
      });
    }
    this._globalScope.Jupyter = jupyter;
  }

  /**
   * Show A2UI v1.0 messages as a form; resolves with {action, context, data}.
   */
  private _a2uiInput = async (
    messages: unknown,
    options?: {
      prompt?: string;
      submit?: unknown;
      cancel?: unknown;
      signal?: AbortSignal;
    }
  ) => {
    const opts = this._a2uiOptions(options);
    const copy = (names: unknown) =>
      Array.isArray(names) ? [...names] : names;
    const submit = opts.submit === undefined ? ['submit'] : copy(opts.submit);
    const request = createA2uiInputRequest(messages as never, {
      prompt: opts.prompt,
      submit: submit as never,
      cancel: copy(opts.cancel) as never
    });
    return decodeA2uiInputReply(
      await this._requestInput(request, false, opts.signal),
      submit as never
    );
  };

  /**
   * Show a simple form; resolves with its data, number fields as numbers.
   */
  private _a2uiFormInput = async (
    fields: unknown,
    options?: A2uiFormInputOptions & { signal?: AbortSignal }
  ) => {
    const opts = this._a2uiOptions(options) as A2uiFormInputOptions & {
      signal?: AbortSignal;
    };
    const request = createA2uiFormInputRequest(fields as never, opts);
    return decodeA2uiFormInputReply(
      fields as never,
      await this._requestInput(request, false, opts.signal),
      opts
    );
  };

  private _a2uiOptions(options: unknown): Record<string, any> {
    if (options === undefined || options === null) {
      return {};
    }
    if (typeof options !== 'object') {
      throw new A2uiInputError('A2UI input options must be an object');
    }
    return options as Record<string, any>;
  }

  /**
   * Restore previous Jupyter binding.
   */
  private _restoreJupyterGlobal(): void {
    if (this._previousJupyter === undefined) {
      delete this._globalScope.Jupyter;
      return;
    }
    this._globalScope.Jupyter = this._previousJupyter;
  }

  private _globalScope: Record<string, any>;
  private _onOutput: RuntimeOutputHandler;
  private _executor: JavaScriptExecutor;
  private _commManager: CommManager;
  private _executionActive = false;
  private _inputContext: {
    parentMessageId?: string;
    allowStdin: boolean;
  } | null = null;
  private _pendingInputs = new Map<
    string,
    { resolve: (value: string) => void; reject: (error: Error) => void }
  >();
  private _widgetClasses: Record<string, unknown> | null = null;
  private _previousJupyter: any;
  private _previousDisplay: any;
  private _skipInputAndDisplayGlobals: boolean;
  private _skipCommGlobal: boolean;
  private _originalOnError: any;
  private _originalConsole: {
    log: Console['log'];
    info: Console['info'];
    error: Console['error'];
    warn: Console['warn'];
    debug: Console['debug'];
    dir: Console['dir'];
    trace: Console['trace'];
    table: Console['table'];
  } | null = null;
}

/**
 * A namespace for JavaScriptRuntimeEvaluator statics.
 */
export namespace JavaScriptRuntimeEvaluator {
  /**
   * The instantiation options for a runtime evaluator.
   */
  export interface IOptions {
    globalScope: Record<string, any>;
    onOutput: RuntimeOutputHandler;
    executor?: JavaScriptExecutor;
    /**
     * Skip installing `display` and the input members of `Jupyter`
     * (`input`, `widgetInput`, `a2ui*`, and the related error classes).
     * Use when the host owns those globals.
     */
    skipInputAndDisplayGlobals?: boolean;
    /**
     * Skip installing `Jupyter.comm` and `Jupyter.widgets`. Use when the
     * host owns comm routing and must not run a second comm manager.
     */
    skipCommGlobal?: boolean;
  }
}
