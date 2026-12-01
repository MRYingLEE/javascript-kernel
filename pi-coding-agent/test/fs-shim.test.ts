import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

interface ITemporaryFileHandle {
  readFile(): Promise<Uint8Array>;
  close(): Promise<void>;
}

interface IShimFs {
  createWriteStream(
    path: string,
    options: { flags: string }
  ): {
    write(data: Uint8Array): boolean;
    end(): void;
    once(event: string, handler: (...args: unknown[]) => void): void;
    on(event: string, handler: (...args: unknown[]) => void): void;
  };
  promises: {
    open(path: string, flags: string): Promise<ITemporaryFileHandle>;
    rm(path: string, options: { force: boolean }): Promise<void>;
    writeFile(path: string, data: string): Promise<void>;
  };
}

describe('browser fs shim temporary output', () => {
  it('stores Pi output files under /tmp while keeping other paths read-only', async () => {
    const source = readFileSync(
      new URL('../src/shims/fs.cjs', import.meta.url),
      'utf8'
    );
    const sandbox: Record<string, unknown> = {
      module: { exports: {} },
      require: createRequire(import.meta.url),
      __PI_FILES__: { '/pi/package.json': '{}' },
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      URL,
      queueMicrotask
    };
    runInNewContext(source, sandbox);
    const fs = (sandbox.module as { exports: IShimFs }).exports;
    const path = '/tmp/pi-test-output';
    const stream = fs.createWriteStream(path, { flags: 'wx' });
    const closed = new Promise<void>((resolve, reject) => {
      stream.once('close', () => resolve());
      stream.on('error', reject);
    });
    stream.write(new TextEncoder().encode('complete output'));
    stream.end();
    await closed;

    const file = await fs.promises.open(path, 'r');
    expect(new TextDecoder().decode(await file.readFile())).toBe(
      'complete output'
    );
    await file.close();
    await fs.promises.rm(path, { force: true });
    await expect(
      fs.promises.writeFile('/home/user/forbidden', 'no')
    ).rejects.toMatchObject({ code: 'EROFS' });
  });

  it('rejects directory and removal writes with EROFS instead of missing exports', () => {
    const source = readFileSync(
      new URL('../src/shims/fs.cjs', import.meta.url),
      'utf8'
    );
    const sandbox: Record<string, unknown> = {
      module: { exports: {} },
      require: createRequire(import.meta.url),
      __PI_FILES__: { '/pi/package.json': '{}' },
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      URL,
      queueMicrotask
    };
    runInNewContext(source, sandbox);
    const fs = (sandbox.module as { exports: Record<string, unknown> }).exports;
    const mkdirSync = fs.mkdirSync as (path: string) => void;
    let error: unknown;
    try {
      mkdirSync('/.pi/agent');
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'EROFS' });
  });
});
