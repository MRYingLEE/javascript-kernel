import { afterEach, describe, expect, it, vi } from "vitest";
import {
  A2UI_FORM_TOOL_DESCRIPTION,
  A2UI_FORM_TOOL_EXAMPLE,
  createA2uiFormTool,
  type IA2uiFormDisplay,
  type IA2uiInputResult,
} from "../src/a2ui-form-tool";
import { createA2uiInputRequest } from "../../packages/javascript-kernel/src/a2ui_input";

const params = { messages: A2UI_FORM_TOOL_EXAMPLE };
const submitted: IA2uiInputResult = {
  action: "submit",
  context: {},
  data: { age: "36" },
};

function fakeDisplay(
  show: IA2uiFormDisplay["show"] = async () => submitted,
  modes: IA2uiFormDisplay["modes"] = ["sync"],
): IA2uiFormDisplay {
  return { modes, show: vi.fn(show) };
}

function execute(
  tool: ReturnType<typeof createA2uiFormTool>,
  args: unknown = params,
  signal?: AbortSignal,
) {
  return tool.execute("a2ui-test", args as never, signal, undefined, {} as never);
}

function namedError(
  name: string,
  properties: Record<string, unknown> = {},
): Error & Record<string, unknown> {
  return Object.assign(new Error("form failure"), { name }, properties);
}

describe("createA2uiFormTool", () => {
  const originalJupyter = Object.getOwnPropertyDescriptor(globalThis, "Jupyter");
  const originalXeusInput = Object.getOwnPropertyDescriptor(
    globalThis,
    "a2uiInput",
  );

  afterEach(() => {
    if (originalJupyter) {
      Object.defineProperty(globalThis, "Jupyter", originalJupyter);
    } else {
      Reflect.deleteProperty(globalThis, "Jupyter");
    }
    if (originalXeusInput) {
      Object.defineProperty(globalThis, "a2uiInput", originalXeusInput);
    } else {
      Reflect.deleteProperty(globalThis, "a2uiInput");
    }
  });

  it("returns submitted raw data and applies the agent label and defaults", async () => {
    const display = fakeDisplay();
    const tool = createA2uiFormTool({ display });
    const result = await execute(tool, { ...params, prompt: "Your age?" });

    expect(tool.executionMode).toBe("sequential");
    expect(display.show).toHaveBeenCalledWith(params.messages, {
      prompt: "Agent form: Your age?",
      submit: ["submit"],
      cancel: ["cancel"],
      mode: "sync",
      signal: undefined,
    });
    expect(result).toMatchObject({
      content: [{ type: "text", text: JSON.stringify(submitted) }],
      details: { status: "submitted", action: "submit", data: { age: "36" } },
    });
  });

  it("uses the base label when prompt is omitted", async () => {
    const display = fakeDisplay();
    await execute(createA2uiFormTool({ display }));
    expect(display.show).toHaveBeenCalledWith(
      params.messages,
      expect.objectContaining({ prompt: "Agent form" }),
    );
  });

  it("treats cancellation as a normal result", async () => {
    const display = fakeDisplay(async () => {
      throw namedError("A2uiInputCancelled");
    });
    expect(await execute(createA2uiFormTool({ display }))).toMatchObject({
      details: { status: "cancelled" },
    });
  });

  it.each([
    ["invalid_request", "invalid_arguments"],
    ["request_too_large", "request_too_large"],
    ["invalid_reply", "reply_invalid"],
    ["frontend_error", "reply_error"],
  ] as const)("maps codec reason %s", async (reason, code) => {
    const display = fakeDisplay(async () => {
      throw namedError("A2uiInputError", {
        reason,
        ...(reason === "frontend_error" ? { code: "render_failed" } : {}),
      });
    });
    const result = await execute(createA2uiFormTool({ display }));
    expect(result).toMatchObject({
      isError: true,
      details: {
        status: "error",
        code,
        ...(reason === "frontend_error"
          ? { protocolCode: "render_failed" }
          : {}),
      },
    });
  });

  it("maps reason-less A2uiInputError errors to input_failed", async () => {
    const display = fakeDisplay(async () => {
      throw namedError("A2uiInputError");
    });
    expect(await execute(createA2uiFormTool({ display }))).toMatchObject({
      isError: true,
      details: { status: "error", code: "input_failed" },
    });
  });

  it("reports when neither kernel adapter is available", async () => {
    Reflect.deleteProperty(globalThis, "Jupyter");
    Reflect.deleteProperty(globalThis, "a2uiInput");
    expect(await execute(createA2uiFormTool())).toMatchObject({
      isError: true,
      details: { status: "error", code: "display_unavailable" },
    });
  });

  it("reports stdin unavailability as display_unavailable", async () => {
    const display = fakeDisplay(async () => {
      throw namedError("InputUnavailableError");
    });
    expect(await execute(createA2uiFormTool({ display }))).toMatchObject({
      isError: true,
      details: { status: "error", code: "display_unavailable" },
    });
  });

  it("settles on abort, passes the signal, and ignores a late reply", async () => {
    let resolveForm!: (result: IA2uiInputResult) => void;
    const display = fakeDisplay(
      () =>
        new Promise(resolve => {
          resolveForm = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = execute(
      createA2uiFormTool({ display }),
      params,
      controller.signal,
    );
    controller.abort(new Error("Pi stopped the call"));

    await expect(pending).rejects.toThrow("Pi stopped the call");
    expect(display.show).toHaveBeenCalledWith(
      params.messages,
      expect.objectContaining({ signal: controller.signal }),
    );
    resolveForm(submitted);
  });

  it("shares the sync slot across tool instances", async () => {
    let resolveForm!: (result: IA2uiInputResult) => void;
    const display = fakeDisplay(
      () =>
        new Promise(resolve => {
          resolveForm = resolve;
        }),
    );
    const first = execute(createA2uiFormTool({ display }));
    const second = await execute(createA2uiFormTool({ display }));

    expect(second).toMatchObject({
      isError: true,
      details: { status: "error", code: "form_busy" },
    });
    resolveForm(submitted);
    await first;
  });

  it("allows 16 async forms per realm and rejects the next", async () => {
    const resolvers: Array<(result: IA2uiInputResult) => void> = [];
    const display = fakeDisplay(
      () =>
        new Promise(resolve => {
          resolvers.push(resolve);
        }),
      ["sync", "async"],
    );
    const tool = createA2uiFormTool({ display });
    const pending = Array.from({ length: 17 }, () =>
      execute(tool, { ...params, mode: "async" }),
    );
    const overflow = await pending[16];

    expect(display.show).toHaveBeenCalledTimes(16);
    expect(overflow).toMatchObject({
      isError: true,
      details: { status: "error", code: "form_busy" },
    });
    resolvers.forEach(resolve => resolve(submitted));
    await Promise.all(pending.slice(0, 16));
  });

  it("shows mode only when the injected display supports async", () => {
    const syncSchema = createA2uiFormTool({ display: fakeDisplay() })
      .parameters as { properties: Record<string, unknown> };
    const asyncSchema = createA2uiFormTool({
      display: fakeDisplay(async () => submitted, ["sync", "async"]),
    }).parameters as { properties: Record<string, unknown> };

    expect(syncSchema.properties).not.toHaveProperty("mode");
    expect(asyncSchema.properties).toHaveProperty("mode");
  });

  it("shares the documented A2UI example with the kernel codec", () => {
    expect(A2UI_FORM_TOOL_DESCRIPTION).toContain(
      JSON.stringify(A2UI_FORM_TOOL_EXAMPLE, null, 2),
    );
    expect(() => createA2uiInputRequest(A2UI_FORM_TOOL_EXAMPLE)).not.toThrow();
  });
});
