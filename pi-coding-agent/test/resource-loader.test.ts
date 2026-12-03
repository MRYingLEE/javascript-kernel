import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJupyterResourceLoader } from "../src/resource-loader";

describe("createJupyterResourceLoader", () => {
  let originalHostApi: PropertyDescriptor | undefined;
  let hostCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalHostApi = Object.getOwnPropertyDescriptor(
      globalThis,
      "JupyterKernelHost",
    );
    hostCall = vi.fn(async (_hostId: string, _method: string, args: unknown) => {
      const files = (args as { files: string[] }).files;
      return {
        files: files.map((path) => ({ path, content: `# ${path}` })),
        diagnostics: [],
      };
    });
    Object.defineProperty(globalThis, "JupyterKernelHost", {
      configurable: true,
      value: { call: hostCall },
    });
  });

  afterEach(() => {
    if (originalHostApi) {
      Object.defineProperty(globalThis, "JupyterKernelHost", originalHostApi);
    } else {
      delete (globalThis as { JupyterKernelHost?: unknown }).JupyterKernelHost;
    }
    vi.restoreAllMocks();
  });

  it("loads relative and in-root absolute files with one host call", async () => {
    const loader = await createJupyterResourceLoader({
      cwd: "/drive/projects/demo",
      contextFiles: ["AGENTS.md", "/drive/projects/demo/docs/README.md"],
    });

    expect(hostCall).toHaveBeenCalledTimes(1);
    expect(hostCall).toHaveBeenCalledWith(
      "jupyter-host",
      "workspace.context.load",
      { root: "/drive/projects/demo", files: ["AGENTS.md", "docs/README.md"] },
      undefined,
    );
    expect(loader.getAgentsFiles()).toEqual({
      agentsFiles: [
        { path: "/drive/projects/demo/AGENTS.md", content: "# AGENTS.md" },
        {
          path: "/drive/projects/demo/docs/README.md",
          content: "# docs/README.md",
        },
      ],
    });
    expect(loader.getAppendSystemPrompt()).toHaveLength(1);
    expect(loader.diagnostics).toEqual([]);
  });

  it("rejects unsafe selections before any host call", async () => {
    const loader = await createJupyterResourceLoader({
      cwd: "/drive/projects/demo",
      contextFiles: [
        "../secret.md",
        "/drive/other/AGENTS.md",
        "/drive/.pi/agent/auth.json",
        "",
        ".",
      ],
    });

    expect(hostCall).not.toHaveBeenCalled();
    expect(loader.getAgentsFiles()).toEqual({ agentsFiles: [] });
    expect(loader.getAppendSystemPrompt()).toEqual([]);
    expect(loader.diagnostics).toHaveLength(5);
    expect(loader.diagnostics.every((d) => d.type === "error")).toBe(true);
    expect(loader.diagnostics[0].message).toContain("path traversal");
    expect(loader.diagnostics[2].message).toContain("credential");
  });

  it("rejects a workspace root outside /drive", async () => {
    await expect(
      createJupyterResourceLoader({ cwd: "/home/ying", contextFiles: [] }),
    ).rejects.toThrow("must be under /drive");
    expect(hostCall).not.toHaveBeenCalled();
  });

  it("reports duplicate selections once", async () => {
    const loader = await createJupyterResourceLoader({
      cwd: "/drive/demo",
      contextFiles: ["AGENTS.md", "./AGENTS.md"],
    });

    expect(hostCall.mock.calls[0][2]).toEqual({
      root: "/drive/demo",
      files: ["AGENTS.md"],
    });
    expect(loader.diagnostics).toEqual([
      expect.objectContaining({
        type: "warning",
        message: expect.stringContaining("Duplicate"),
      }),
    ]);
  });

  it("surfaces host diagnostics with absolute paths", async () => {
    hostCall.mockResolvedValueOnce({
      files: [{ path: "AGENTS.md", content: "rules" }],
      diagnostics: [
        { type: "error", message: "File exceeds the size limit", path: "big.md" },
      ],
    });

    const loader = await createJupyterResourceLoader({
      cwd: "/drive/demo",
      contextFiles: ["AGENTS.md", "big.md"],
    });

    expect(loader.diagnostics).toEqual([
      {
        type: "error",
        message: "File exceeds the size limit",
        path: "/drive/demo/big.md",
      },
    ]);
  });

  it("asks the host again on every reload", async () => {
    const loader = await createJupyterResourceLoader({
      cwd: "/drive/demo",
      contextFiles: ["AGENTS.md"],
    });
    const controller = new AbortController();
    hostCall.mockResolvedValueOnce({
      files: [{ path: "AGENTS.md", content: "updated" }],
      diagnostics: [],
    });

    await loader.reload({ signal: controller.signal });

    expect(hostCall).toHaveBeenCalledTimes(2);
    expect(hostCall.mock.calls[1][3]).toBe(controller.signal);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([
      { path: "/drive/demo/AGENTS.md", content: "updated" },
    ]);
  });

  it("fails closed when the host declines, and clears earlier content", async () => {
    const loader = await createJupyterResourceLoader({
      cwd: "/drive/demo",
      contextFiles: ["AGENTS.md"],
    });
    expect(loader.getAgentsFiles().agentsFiles).toHaveLength(1);
    hostCall.mockRejectedValueOnce(new Error("The tool call was not approved"));

    await expect(loader.reload()).rejects.toThrow("not approved");

    expect(loader.getAgentsFiles()).toEqual({ agentsFiles: [] });
    expect(loader.diagnostics).toEqual([
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("was not loaded"),
      }),
    ]);
  });

  it("does not call the host after abort", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await expect(
      createJupyterResourceLoader({
        cwd: "/drive/demo",
        contextFiles: ["AGENTS.md"],
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled");
    expect(hostCall).not.toHaveBeenCalled();
  });

  it("rejects host responses with files that were not requested", async () => {
    hostCall.mockResolvedValueOnce({
      files: [{ path: "other/secret.md", content: "x" }],
      diagnostics: [],
    });

    await expect(
      createJupyterResourceLoader({
        cwd: "/drive/demo",
        contextFiles: ["AGENTS.md"],
      }),
    ).rejects.toThrow("unrequested file");
  });
});
