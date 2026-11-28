import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ReadToolInput,
  WriteToolInput,
} from "@earendil-works/pi-coding-agent";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { createJupyterTools } from "../src/jupyter-tools";

interface IHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

describe("createJupyterTools", () => {
  let originalHostApi: PropertyDescriptor | undefined;
  let hostCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalHostApi = Object.getOwnPropertyDescriptor(
      globalThis,
      "JupyterKernelHost",
    );
    hostCall = vi.fn(async (_hostId: string, method: string) => {
      if (method === "file.stat") {
        return { exists: true, type: "file", size: 5 };
      }
      if (method === "file.read") {
        return { content: "hello", encoding: "utf8" };
      }
      if (method === "commands.discover") {
        return {
          commands: [
            {
              id: "jupyterlab-ai-commands:execute-in-kernel",
              args: { code: { type: "string" } },
            },
          ],
        };
      }
      if (method === "commands.execute") {
        return {
          success: true,
          commandId: "jupyterlab-ai-commands:execute-in-kernel",
          result: {
            outputs: [
              {
                output_type: "display_data",
                data: {
                  "image/png": "cGxvdA==",
                  "text/plain": "<Figure>",
                },
              },
            ],
          },
        };
      }
      return { written: true };
    });
    Object.defineProperty(globalThis, "JupyterKernelHost", {
      configurable: true,
      value: { call: hostCall } satisfies IHostApi,
    });
  });

  afterEach(() => {
    if (originalHostApi) {
      Object.defineProperty(globalThis, "JupyterKernelHost", originalHostApi);
    } else {
      Reflect.deleteProperty(globalThis, "JupyterKernelHost");
    }
  });

  it("creates Pi file tools and includes the cockle shell by default", () => {
    expect(createJupyterTools().map((tool) => tool.name)).toEqual([
      "read",
      "write",
      "edit",
      "ls",
      "find",
      "grep",
      "bash",
    ]);
    expect(createJupyterTools({ includeShell: false })).toHaveLength(6);
  });

  it("exposes approved Jupyter commands and returns their MIME outputs", async () => {
    const tools = createJupyterTools({ includeJupyterCommands: true });
    const discover = tools.find((tool) => tool.name === "discover_commands")!;
    const execute = tools.find((tool) => tool.name === "execute_command")!;
    const context = { cwd: "/drive" } as never;

    const discovered = await discover.execute(
      "discover-1",
      { query: "execute in kernel" } as never,
      undefined,
      undefined,
      context,
    );
    const result = await execute.execute(
      "execute-1",
      {
        commandId: "jupyterlab-ai-commands:execute-in-kernel",
        args: { code: "display(1)" },
      } as never,
      undefined,
      undefined,
      context,
    );

    expect(discovered.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("jupyterlab-ai-commands:execute-in-kernel"),
    });
    expect(hostCall).toHaveBeenCalledWith(
      "jupyter-ai-command-tools",
      "commands.discover",
      { query: "execute in kernel" },
      undefined,
    );
    expect(hostCall).toHaveBeenCalledWith(
      "jupyter-ai-command-tools",
      "commands.execute",
      {
        commandId: "jupyterlab-ai-commands:execute-in-kernel",
        args: { code: "display(1)" },
      },
      undefined,
    );
    expect(result.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("[attached image]"),
    });
    expect(result.content).toContainEqual({
      type: "image",
      data: "cGxvdA==",
      mimeType: "image/png",
    });
    expect(result.details).toMatchObject({
      mimeBundles: [
        {
          "image/png": "cGxvdA==",
          "text/plain": "<Figure>",
        },
      ],
    });
  });

  it("backs the Pi read and write tools with host calls", async () => {
    const tools = createJupyterTools({ includeShell: false });
    const context = {
      cwd: "/",
    } as Parameters<ReturnType<typeof createReadToolDefinition>["execute"]>[4];
    const readTool = tools.find((tool) => tool.name === "read")!;
    const writeTool = tools.find((tool) => tool.name === "write")!;

    await readTool.execute(
      "read-1",
      { path: "/note.txt" } as ReadToolInput,
      undefined,
      undefined,
      context,
    );
    await writeTool.execute(
      "write-1",
      { path: "/note.txt", content: "updated" } as WriteToolInput,
      undefined,
      undefined,
      context,
    );

    expect(hostCall).toHaveBeenCalledWith(
      "jupyter-host",
      "file.read",
      { path: "/note.txt" },
      undefined,
    );
    expect(hostCall).toHaveBeenCalledWith(
      "jupyter-host",
      "file.write",
      { path: "/note.txt", content: "updated" },
      undefined,
    );
  });

  it("fails clearly when the JavaScript kernel host bridge is absent", async () => {
    Reflect.deleteProperty(globalThis, "JupyterKernelHost");
    const readTool = createJupyterTools({ includeShell: false }).find(
      (tool) => tool.name === "read",
    )!;
    const context = {
      cwd: "/",
    } as Parameters<ReturnType<typeof createReadToolDefinition>["execute"]>[4];

    await expect(
      readTool.execute(
        "read-1",
        { path: "/note.txt" } as ReadToolInput,
        undefined,
        undefined,
        context,
      ),
    ).rejects.toThrow(/host bridge is unavailable/);
  });
});
