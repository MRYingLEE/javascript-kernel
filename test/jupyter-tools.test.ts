import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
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
  let hostCall: Mock<IHostApi["call"]>;

  beforeEach(() => {
    originalHostApi = Object.getOwnPropertyDescriptor(
      globalThis,
      "JupyterKernelHost",
    );
    hostCall = vi.fn<IHostApi["call"]>(async (_hostId, method) => {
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
  it("greps host files with globs, merged context, and skipped binaries", async () => {
    const files: Record<string, { content: string; encoding?: string }> = {
      "/drive/a.py": { content: "x = 1\r\ntodo one\r\ntodo two\r\nend" },
      "/drive/b.txt": { content: "todo not a python file" },
      "/drive/data.py": { content: "AAAA", encoding: "base64" },
      "/drive/pkg/c.py": { content: "todo nested" },
    };
    const directories: Record<string, string[]> = {
      "/drive": ["a.py", "b.txt", "data.py", "pkg"],
      "/drive/pkg": ["c.py"],
    };
    hostCall.mockImplementation(async (_hostId, method, args) => {
      const path = (args as { path: string }).path;
      if (method === "file.stat") {
        return path in directories
          ? { exists: true, type: "directory" }
          : path in files
            ? { exists: true, type: "file", size: files[path].content.length }
            : { exists: false };
      }
      if (method === "file.list") {
        return directories[path];
      }
      if (method === "file.read") {
        return { encoding: "utf8", ...files[path] };
      }
      throw new Error(`Unexpected ${method}`);
    });
    const grep = createJupyterTools({ includeShell: false }).find(
      (tool) => tool.name === "grep",
    )!;

    const result = await grep.execute(
      "grep-1",
      { pattern: "TODO", ignoreCase: true, glob: "./*.py", context: 1 } as never,
      undefined,
      undefined,
      { cwd: "/drive" } as never,
    );

    expect(result.content[0]).toEqual({
      type: "text",
      text: [
        "a.py-1- x = 1",
        "a.py:2: todo one",
        "a.py:3: todo two",
        "a.py-4- end",
        "pkg/c.py:1: todo nested",
        "",
        "[1 large or binary files skipped]",
      ].join("\n"),
    });
    expect(hostCall).not.toHaveBeenCalledWith(
      "jupyter-host",
      "file.read",
      { path: "/drive/b.txt" },
      undefined,
    );
  });

  it("strips terminal escapes from shell output and reports shell errors", async () => {
    hostCall.mockResolvedValueOnce({
      status: "error",
      output: "\x1b[31mfailed\x1b[0m",
      exitCode: null,
      message: "cockle: command not found",
    });
    const bash = createJupyterTools().find((tool) => tool.name === "bash")!;

    const result = await bash.execute(
      "bash-1",
      { command: "missing" } as never,
      undefined,
      undefined,
      { cwd: "/drive" } as never,
    );

    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("failed\ncockle: command not found");
    expect(text).not.toContain("\x1b");
  });
});
