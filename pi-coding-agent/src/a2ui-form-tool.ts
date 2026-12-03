import {
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { errorMessage, isRecord, throwIfAborted } from "./host";

export interface IA2uiInputResult {
  action: string;
  context: Record<string, unknown>;
  data: Record<string, unknown>;
}

export interface IA2uiFormShowOptions {
  prompt?: string;
  submit: readonly string[];
  cancel: readonly string[];
  mode: "sync" | "async";
  signal?: AbortSignal;
}

export interface IA2uiFormDisplay {
  readonly modes: readonly ("sync" | "async")[];
  /** Settle only when the display no longer owns the form slot, including on abort. */
  show(
    messages: readonly unknown[],
    options: IA2uiFormShowOptions,
  ): Promise<IA2uiInputResult>;
}

export type A2uiFormErrorCode =
  | "display_unavailable"
  | "mode_unsupported"
  | "invalid_arguments"
  | "request_too_large"
  | "form_busy"
  | "reply_invalid"
  | "reply_error"
  | "input_failed";

export type A2uiFormToolDetails =
  | {
      status: "submitted";
      action: string;
      context: Record<string, unknown>;
      data: Record<string, unknown>;
    }
  | { status: "cancelled" }
  | {
      status: "error";
      code: A2uiFormErrorCode;
      message: string;
      protocolCode?: string;
    };

export const A2UI_FORM_TOOL_EXAMPLE = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "form",
      catalogId:
        "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      dataModel: { name: "" },
      components: [
        { id: "root", component: "Card", child: "col" },
        { id: "col", component: "Column", children: ["name", "actions"] },
        {
          id: "name",
          component: "TextField",
          label: "Name",
          value: { "@path": "/name" },
        },
        {
          id: "actions",
          component: "Row",
          justify: "end",
          children: ["cancel", "ok"],
        },
        {
          id: "cancel",
          component: "Button",
          child: "cancel_t",
          action: { event: { name: "cancel" } },
        },
        { id: "cancel_t", component: "Text", text: "Cancel" },
        {
          id: "ok",
          component: "Button",
          child: "ok_t",
          variant: "primary",
          action: { event: { name: "submit" } },
        },
        { id: "ok_t", component: "Text", text: "Submit" },
      ],
    },
  },
] as const;

const A2UI_EXAMPLE_JSON = JSON.stringify(A2UI_FORM_TOOL_EXAMPLE, null, 2);

export const A2UI_FORM_TOOL_DESCRIPTION = `Collect structured input or a choice from the user mid-task. Do not use for yes/no questions chat can handle, or information already given. Never ask for passwords, API keys, or other secrets.

Pass raw A2UI v1.0 messages: one createSurface first, then optional updateComponents or updateDataModel messages for that surface. Use the basic catalog and put form values in the surface dataModel. Buttons submit or cancel by their action.event.name; use the default names "submit" and "cancel", or pass the corresponding submit/cancel action lists. Actions outside those lists are ignored; cancel: [] also removes Escape. Read answers from the returned data by their @path. Number fields return strings.

Minimal example:
\`\`\`json
${A2UI_EXAMPLE_JSON}
\`\`\``;

interface A2uiFormToolOptions {
  display?: IA2uiFormDisplay;
}

interface A2uiFormToolParams {
  messages: readonly unknown[];
  prompt?: string;
  submit?: string[];
  cancel?: string[];
  mode?: "sync" | "async";
}

interface GlobalA2uiInputOptions {
  prompt?: string;
  submit: readonly string[];
  cancel: readonly string[];
  mode?: "sync" | "async";
  signal?: AbortSignal;
}

type GlobalA2uiInput = (
  messages: readonly unknown[],
  options: GlobalA2uiInputOptions,
) => Promise<IA2uiInputResult>;

const FORM_SLOTS_KEY = Symbol.for(
  "@jupyterlite/pi-coding-agent/a2ui-form-slots",
);
const MAX_ASYNC_FORMS = 16;
const DEFAULT_MODES = ["sync"] as const;

function globalA2uiInput(): {
  Jupyter?: { a2uiInput?: GlobalA2uiInput };
  a2uiInput?: GlobalA2uiInput;
} {
  return globalThis as typeof globalThis & {
    Jupyter?: { a2uiInput?: GlobalA2uiInput };
    a2uiInput?: GlobalA2uiInput;
  };
}

function getDefaultDisplay(): IA2uiFormDisplay | undefined {
  const runtime = globalA2uiInput();
  const jupyter = runtime.Jupyter;
  const javascriptInput = jupyter?.a2uiInput;
  if (typeof javascriptInput === "function") {
    return {
      modes: DEFAULT_MODES,
      show: (messages, options) =>
        javascriptInput.call(jupyter, messages, {
          prompt: options.prompt,
          submit: options.submit,
          cancel: options.cancel,
          signal: options.signal,
        }),
    };
  }

  const xeusInput = runtime.a2uiInput;
  if (typeof xeusInput === "function") {
    return {
      modes: DEFAULT_MODES,
      show: (messages, options) =>
        xeusInput.call(runtime, messages, {
          prompt: options.prompt,
          submit: options.submit,
          cancel: options.cancel,
          mode: options.mode,
          signal: options.signal,
        }),
    };
  }
  return undefined;
}

function acquireFormSlot(mode: "sync" | "async"): (() => void) | undefined {
  const realm = globalThis as typeof globalThis & Record<symbol, unknown>;
  let slots = realm[FORM_SLOTS_KEY] as Map<"sync" | "async", number> | undefined;
  if (!slots) {
    slots = new Map();
    Object.defineProperty(realm, FORM_SLOTS_KEY, { value: slots });
  }
  const limit = mode === "sync" ? 1 : MAX_ASYNC_FORMS;
  const active = slots.get(mode) ?? 0;
  if (active >= limit) {
    return undefined;
  }
  slots.set(mode, active + 1);
  return () => {
    const remaining = (slots?.get(mode) ?? 1) - 1;
    if (remaining === 0) {
      slots?.delete(mode);
    } else {
      slots?.set(mode, remaining);
    }
  };
}

function errorName(error: unknown): string | undefined {
  return isRecord(error) && typeof error.name === "string"
    ? error.name
    : undefined;
}

function inputErrorMessage(error: unknown): string {
  return isRecord(error) && typeof error.message === "string"
    ? error.message
    : errorMessage(error);
}

function errorResult(
  code: A2uiFormErrorCode,
  message: string,
  protocolCode?: string,
): {
  content: { type: "text"; text: string }[];
  details: A2uiFormToolDetails;
  isError: true;
} {
  return {
    content: [{ type: "text" as const, text: message }],
    details: {
      status: "error" as const,
      code,
      message,
      ...(protocolCode === undefined ? {} : { protocolCode }),
    } as A2uiFormToolDetails,
    isError: true,
  };
}

function mapInputError(error: unknown) {
  const name = errorName(error);
  if (name === "A2uiInputCancelled") {
    return {
      content: [
        {
          type: "text" as const,
          text: "The user cancelled the form. Do not ask again unless they request it.",
        },
      ],
      details: { status: "cancelled" } as A2uiFormToolDetails,
    };
  }

  if (name === "InputUnavailableError") {
    return errorResult(
      "display_unavailable",
      "Form input is unavailable. Run the agent cell with allow_stdin enabled and await session.prompt().",
    );
  }

  const reason =
    isRecord(error) && typeof error.reason === "string"
      ? error.reason
      : undefined;
  if (name === "A2uiInputError") {
    switch (reason) {
      case "invalid_request":
        return errorResult("invalid_arguments", inputErrorMessage(error));
      case "request_too_large":
        return errorResult(
          "request_too_large",
          "The form request is too large. Shrink the form and try again.",
        );
      case "invalid_reply":
        return errorResult("reply_invalid", inputErrorMessage(error));
      case "frontend_error": {
        const protocolCode =
          isRecord(error) && typeof error.code === "string"
            ? error.code
            : undefined;
        return errorResult(
          "reply_error",
          inputErrorMessage(error),
          protocolCode,
        );
      }
    }
  }
  return errorResult("input_failed", inputErrorMessage(error));
}

function raceWithAbort<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return pending;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Operation aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
  return Promise.race([pending, aborted]).finally(() => {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

/**
 * Create an opt-in Pi tool that displays an A2UI form through the active kernel.
 */
export function createA2uiFormTool(
  options: A2uiFormToolOptions = {},
): ToolDefinition {
  const adapter = options.display;
  const modes = [...(adapter?.modes ?? DEFAULT_MODES)];
  const defaultMode = modes.includes("sync") ? "sync" : modes[0];
  const properties: Record<string, unknown> = {
    messages: {
      type: "array",
      items: { type: "object", additionalProperties: true },
      minItems: 1,
      maxItems: 256,
    },
    prompt: { type: "string", maxLength: 200 },
    submit: {
      type: "array",
      items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_.:-]{0,127}$" },
      minItems: 1,
      maxItems: 16,
      uniqueItems: true,
      default: ["submit"],
    },
    cancel: {
      type: "array",
      items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_.:-]{0,127}$" },
      minItems: 0,
      maxItems: 16,
      uniqueItems: true,
      default: ["cancel"],
    },
  };
  if (modes.includes("async")) {
    properties.mode = {
      type: "string",
      enum: modes,
      default: defaultMode,
    };
  }

  return defineTool({
    name: "a2ui_form",
    label: "A2UI Form",
    description: A2UI_FORM_TOOL_DESCRIPTION,
    promptSnippet: "Collect structured input from the user with an A2UI form",
    promptGuidelines: [
      "Use only for structured input or a choice the user must provide mid-task. Do not ask for secrets. Submit raw A2UI v1.0 messages and read the user's reply from data.",
    ],
    parameters: {
      type: "object",
      properties,
      required: ["messages"],
      additionalProperties: false,
    } as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_toolCallId, rawParams, signal) {
      throwIfAborted(signal);
      const params = rawParams as A2uiFormToolParams;
      const display = adapter ?? getDefaultDisplay();
      if (!display) {
        return errorResult(
          "display_unavailable",
          "No A2UI form display is available in this runtime.",
        );
      }

      const mode = params.mode ?? defaultMode;
      if (!mode || !modes.includes(mode)) {
        return errorResult(
          "mode_unsupported",
          mode
            ? `The A2UI display does not support ${mode} mode.`
            : "The A2UI display does not support any form mode.",
        );
      }

      const release = acquireFormSlot(mode);
      if (!release) {
        return errorResult(
          "form_busy",
          `The ${mode} form slot is full. Wait for an open form to finish.`,
        );
      }

      // Aborting Pi's wait must not release a slot the adapter still owns.
      const shown = (async () => {
        try {
          return await display.show(params.messages, {
            prompt:
              params.prompt === undefined
                ? "Agent form"
                : `Agent form: ${params.prompt}`,
            submit: params.submit ?? ["submit"],
            cancel: params.cancel ?? ["cancel"],
            mode,
            signal,
          });
        } finally {
          release();
        }
      })();
      try {
        const result = await raceWithAbort(shown, signal);
        throwIfAborted(signal);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                action: result.action,
                context: result.context,
                data: result.data,
              }),
            },
          ],
          details: {
            status: "submitted" as const,
            action: result.action,
            context: result.context,
            data: result.data,
          } as A2uiFormToolDetails,
        };
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason ?? error;
        }
        return mapInputError(error);
      }
    },
  }) as ToolDefinition;
}
