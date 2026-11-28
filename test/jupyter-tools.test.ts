import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ReadToolInput,
  WriteToolInput
} from '@earendil-works/pi-coding-agent';
import { createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import { createJupyterTools } from '../src/jupyter-tools';

interface IHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal
  ): Promise<unknown>;
}

describe('createJupyterTools', () => {
  let originalHostApi: PropertyDescriptor | undefined;
  let hostCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalHostApi = Object.getOwnPropertyDescriptor(
      globalThis,
      'JupyterKernelHost'
    );
    hostCall = vi.fn(async (_hostId: string, method: string) => {
      if (method === 'file.stat') {
        return { exists: true, type: 'file', size: 5 };
      }
      if (method === 'file.read') {
        return { content: 'hello', encoding: 'utf8' };
      }
      return { written: true };
    });
    Object.defineProperty(globalThis, 'JupyterKernelHost', {
      configurable: true,
      value: { call: hostCall } satisfies IHostApi
    });
  });

  afterEach(() => {
    if (originalHostApi) {
      Object.defineProperty(
        globalThis,
        'JupyterKernelHost',
        originalHostApi
      );
    } else {
      Reflect.deleteProperty(globalThis, 'JupyterKernelHost');
    }
  });

  it('creates Pi file tools and includes the cockle shell by default', () => {
    expect(createJupyterTools().map(tool => tool.name)).toEqual([
      'read',
      'write',
      'edit',
      'ls',
      'find',
      'grep',
      'bash'
    ]);
    expect(createJupyterTools({ includeShell: false })).toHaveLength(6);
  });

  it('backs the Pi read and write tools with host calls', async () => {
    const tools = createJupyterTools({ includeShell: false });
    const context = {
      cwd: '/'
    } as Parameters<
      ReturnType<typeof createReadToolDefinition>['execute']
    >[4];
    const readTool = tools.find(tool => tool.name === 'read')!;
    const writeTool = tools.find(tool => tool.name === 'write')!;

    await readTool.execute(
      'read-1',
      { path: '/note.txt' } as ReadToolInput,
      undefined,
      undefined,
      context
    );
    await writeTool.execute(
      'write-1',
      { path: '/note.txt', content: 'updated' } as WriteToolInput,
      undefined,
      undefined,
      context
    );

    expect(hostCall).toHaveBeenCalledWith(
      'jupyter-host',
      'file.read',
      { path: '/note.txt' },
      undefined
    );
    expect(hostCall).toHaveBeenCalledWith(
      'jupyter-host',
      'file.write',
      { path: '/note.txt', content: 'updated' },
      undefined
    );
  });

  it('fails clearly when the JavaScript kernel host bridge is absent', async () => {
    Reflect.deleteProperty(globalThis, 'JupyterKernelHost');
    const readTool = createJupyterTools({ includeShell: false }).find(
      tool => tool.name === 'read'
    )!;
    const context = {
      cwd: '/'
    } as Parameters<
      ReturnType<typeof createReadToolDefinition>['execute']
    >[4];

    await expect(
      readTool.execute(
        'read-1',
        { path: '/note.txt' } as ReadToolInput,
        undefined,
        undefined,
        context
      )
    ).rejects.toThrow(/host bridge is unavailable/);
  });
});
