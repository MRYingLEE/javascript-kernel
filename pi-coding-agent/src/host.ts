/**
 * The JavaScript kernel's host-call seam. The kernel exposes
 * `globalThis.JupyterKernelHost`; each host extension registers a handler ID.
 */

export const JUPYTER_HOST_ID = "jupyter-host";
export const COMMAND_HOST_ID = "jupyter-ai-command-tools";

interface IHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

const UNAVAILABLE: Record<string, string> = {
  [JUPYTER_HOST_ID]:
    "The JavaScript kernel host bridge is unavailable. Enable the JavaScript kernel host-tools extension.",
  [COMMAND_HOST_ID]:
    "The Jupyter command bridge is unavailable. Enable the jupyter-ai-command-tools host bridge.",
};

export async function callHost(
  hostId: string,
  method: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const host = (globalThis as { JupyterKernelHost?: IHostApi })
    .JupyterKernelHost;
  if (!host) {
    throw new Error(
      UNAVAILABLE[hostId] ?? `The ${hostId} host bridge is unavailable.`,
    );
  }
  throwIfAborted(signal);
  return host.call(hostId, method, args, signal);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Operation aborted");
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
