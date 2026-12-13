// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Dialog, InputDialog } from '@jupyterlab/apputils';
import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { IJavaScriptKernelStartupRegistry } from '@jupyterlite/javascript-kernel';
import type { Contents } from '@jupyterlab/services';
import type { JavaScriptKernel } from '@jupyterlite/javascript-kernel';
import { requestApproval } from './approval';

const HOST_ID = 'jupyter-host';
const DRIVE = '/drive';
const CONTEXT_MAX_FILES = 10;
const CONTEXT_MAX_FILE_BYTES = 64 * 1024;
const CONTEXT_MAX_TOTAL_BYTES = 256 * 1024;
const CONTEXT_FILE_TYPE = /\.(?:md|markdown|txt)$/i;
const SHELL_COMMANDS = {
  execute: '@jupyterlite/terminal:execute-shell',
  start: '@jupyterlite/terminal:start-shell',
  shutdown: '@jupyterlite/terminal:shutdown-shell'
};

interface IFileStat {
  exists: boolean;
  type?: 'file' | 'directory' | 'notebook';
  size?: number;
}

interface IFileRead {
  content: string;
  encoding: 'utf8' | 'base64';
}

interface IContextCandidate {
  relative: string;
  absolute: string;
  size?: number;
}

interface IContextDiagnostic {
  type: 'error';
  message: string;
  path?: string;
}

interface IWorkspaceContextResult {
  files: { path: string; content: string }[];
  diagnostics: IContextDiagnostic[];
}

interface ICockleResult {
  status: 'ok' | 'error' | 'timeout';
  output: string;
  exitCode: number | null;
  message: string;
}

const hostTools: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlite/javascript-kernel-extension:host-tools',
  autoStart: true,
  requires: [IJavaScriptKernelStartupRegistry],
  activate: (
    app: JupyterFrontEnd,
    registry: IJavaScriptKernelStartupRegistry
  ) => {
    const contents = app.serviceManager.contents;
    const extension: JavaScriptKernel.IStartupExtension = {
      id: HOST_ID,
      activate: context => {
        context.registerHostCallHandler(HOST_ID, (method, args, signal) =>
          dispatchHostCall(app, contents, method, args, signal)
        );
      },
      deactivate: context => {
        context.unregisterHostCallHandler(HOST_ID);
      }
    };
    registry.registerStartupExtension(extension);
  }
};

export default hostTools;

async function dispatchHostCall(
  app: JupyterFrontEnd,
  contents: Contents.IManager,
  method: string,
  args: unknown,
  signal: AbortSignal
): Promise<unknown> {
  throwIfAborted(signal);
  const input = asRecord(args);
  switch (method) {
    case 'file.stat':
      return fileStat(contents, filePath(input.path));
    case 'file.list':
      return fileList(contents, filePath(input.path));
    case 'file.read':
      return fileRead(contents, filePath(input.path));
    case 'workspace.context.load':
      return loadWorkspaceContext(contents, input, signal);
    case 'credential.prompt': {
      const provider = requiredString(input.provider, 'provider');
      const result = await InputDialog.getPassword({
        title: `Enter ${provider} API key`,
        label: `${provider} API key`,
        okLabel: 'Use API key',
        required: true
      });
      if (!result.button.accept) {
        throw new Error('Credential entry was cancelled');
      }
      const credential =
        typeof result.value === 'string' ? result.value.trim() : '';
      if (!credential) {
        throw new Error('Credential cannot be empty');
      }
      return credential;
    }
    case 'file.write': {
      const path = filePath(input.path);
      const content = requiredString(input.content, 'content');
      await requestApproval({
        title: 'Allow Pi to write a file?',
        detail: `${path}\n\n${content.slice(0, 1000)}${content.length > 1000 ? '\n…' : ''}`,
        deniedMessage: 'The tool call was not approved',
        key: `file.write:${path}`
      });
      throwIfAborted(signal);
      await ensureParentDirectories(contents, path);
      const model = path.endsWith('.ipynb')
        ? {
            type: 'notebook' as const,
            format: 'json' as const,
            content: JSON.parse(content)
          }
        : { type: 'file' as const, format: 'text' as const, content };
      const target = contentsPath(path);
      await contents.save(target, model);
      const saved = await contents
        .get(target, { content: false })
        .catch(() => null);
      if (!saved || saved.type === 'directory') {
        throw new Error(`File was not written: ${path}`);
      }
      return { written: true };
    }
    case 'shell.exec': {
      if (!app.commands.hasCommand(SHELL_COMMANDS.execute)) {
        throw new Error('The JupyterLite cockle shell is unavailable');
      }
      const command = requiredString(input.command, 'command');
      const cwd = filePath(input.cwd ?? DRIVE);
      const timeout =
        typeof input.timeout === 'number' && Number.isFinite(input.timeout)
          ? Math.max(1, Math.min(input.timeout, 600))
          : 120;
      await requestApproval({
        title: 'Allow Pi to run a shell command?',
        detail: `${cwd}$ ${command.slice(0, 1000)}${command.length > 1000 ? '\n…' : ''}`,
        deniedMessage: 'The tool call was not approved',
        key: `shell.exec:${cwd}:${command}`
      });
      throwIfAborted(signal);
      return executeCockle(app, command, cwd, timeout * 1000, signal);
    }
    default:
      throw new Error(`Unsupported Jupyter host method: ${method}`);
  }
}

async function fileStat(
  contents: Contents.IManager,
  absolutePath: string
): Promise<IFileStat> {
  try {
    const model = await contents.get(contentsPath(absolutePath), {
      content: false
    });
    return {
      exists: true,
      type:
        model.type === 'directory'
          ? 'directory'
          : model.type === 'notebook'
            ? 'notebook'
            : 'file',
      size: model.size ?? undefined
    };
  } catch (error) {
    if (isNotFound(error)) {
      return { exists: false };
    }
    throw error;
  }
}

async function fileList(
  contents: Contents.IManager,
  absolutePath: string
): Promise<string[]> {
  const model = await contents.get(contentsPath(absolutePath), {
    content: true
  });
  if (model.type !== 'directory' || !Array.isArray(model.content)) {
    throw new Error(`Not a directory: ${absolutePath}`);
  }
  return model.content.map(entry => entry.name);
}

async function fileRead(
  contents: Contents.IManager,
  absolutePath: string
): Promise<IFileRead> {
  const image = /\.(?:gif|jpe?g|png|webp)$/i.test(absolutePath);
  const notebook = absolutePath.endsWith('.ipynb');
  const model = await contents.get(contentsPath(absolutePath), {
    content: true,
    type: notebook ? 'notebook' : 'file',
    format: image ? 'base64' : notebook ? 'json' : 'text'
  });
  if (model.type === 'directory') {
    throw new Error(`Cannot read a directory: ${absolutePath}`);
  }
  if (notebook) {
    return {
      content: JSON.stringify(model.content, null, 1),
      encoding: 'utf8'
    };
  }
  if (typeof model.content !== 'string') {
    throw new Error(`Unsupported file content: ${absolutePath}`);
  }
  return { content: model.content, encoding: image ? 'base64' : 'utf8' };
}

async function loadWorkspaceContext(
  contents: Contents.IManager,
  input: Record<string, unknown>,
  signal: AbortSignal
): Promise<IWorkspaceContextResult> {
  const root = filePath(input.root);
  const rootStat = await fileStat(contents, root);
  if (rootStat.type !== 'directory') {
    throw new Error(`Workspace root is not a directory: ${root}`);
  }
  if (!Array.isArray(input.files)) {
    throw new Error('Host call requires a files array');
  }
  if (input.files.length > CONTEXT_MAX_FILES) {
    throw new Error(
      `Workspace context allows at most ${CONTEXT_MAX_FILES} files`
    );
  }

  const diagnostics: IContextDiagnostic[] = [];
  const candidates: IContextCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of input.files) {
    throwIfAborted(signal);
    let planned: IContextCandidate;
    try {
      planned = resolveContextFile(root, entry);
    } catch (error) {
      diagnostics.push({ type: 'error', message: errorMessage(error) });
      continue;
    }
    if (seen.has(planned.absolute)) {
      continue;
    }
    seen.add(planned.absolute);
    const skip = (message: string) =>
      diagnostics.push({
        type: 'error',
        message: `${planned.relative}: ${message}`,
        path: planned.relative
      });
    const stat = await fileStat(contents, planned.absolute);
    if (!stat.exists) {
      skip('file not found');
    } else if (stat.type !== 'file') {
      skip('only regular files can be loaded');
    } else if (!CONTEXT_FILE_TYPE.test(planned.relative)) {
      skip('unsupported file type (allowed: .md, .markdown, .txt)');
    } else if (stat.size !== undefined && stat.size > CONTEXT_MAX_FILE_BYTES) {
      skip(`file is larger than ${CONTEXT_MAX_FILE_BYTES} bytes`);
    } else {
      candidates.push({ ...planned, size: stat.size });
    }
  }

  if (candidates.length === 0) {
    return { files: [], diagnostics };
  }
  const knownTotal = candidates.reduce((sum, c) => sum + (c.size ?? 0), 0);
  if (knownTotal > CONTEXT_MAX_TOTAL_BYTES) {
    throw new Error(
      `Workspace context exceeds ${CONTEXT_MAX_TOTAL_BYTES} bytes in total`
    );
  }

  await approveWorkspaceContext(root, candidates, signal);

  const encoder = new TextEncoder();
  const files: { path: string; content: string }[] = [];
  let totalBytes = 0;
  for (const candidate of candidates) {
    throwIfAborted(signal);
    const { content } = await fileRead(contents, candidate.absolute);
    const skip = (message: string) =>
      diagnostics.push({
        type: 'error',
        message: `${candidate.relative}: ${message}`,
        path: candidate.relative
      });
    if (content.includes('\u0000')) {
      skip('binary content is not supported');
      continue;
    }
    const bytes = encoder.encode(content).byteLength;
    if (bytes > CONTEXT_MAX_FILE_BYTES) {
      skip(`file is larger than ${CONTEXT_MAX_FILE_BYTES} bytes`);
      continue;
    }
    totalBytes += bytes;
    if (totalBytes > CONTEXT_MAX_TOTAL_BYTES) {
      throw new Error(
        `Workspace context exceeds ${CONTEXT_MAX_TOTAL_BYTES} bytes in total`
      );
    }
    files.push({ path: candidate.relative, content });
  }
  return { files, diagnostics };
}

function resolveContextFile(root: string, entry: unknown): IContextCandidate {
  const relative = requiredString(entry, 'file path');
  if (relative.startsWith('/') || /(^|[\\/])\.\.([\\/]|$)/.test(relative)) {
    throw new Error(`${relative}: path must stay inside the workspace root`);
  }
  const absolute = filePath(`${root}/${relative}`);
  if (!absolute.startsWith(`${root}/`)) {
    throw new Error(`${relative}: path must stay inside the workspace root`);
  }
  return { relative: absolute.slice(root.length + 1), absolute };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function ensureParentDirectories(
  contents: Contents.IManager,
  absolutePath: string
): Promise<void> {
  const parent = absolutePath.slice(0, absolutePath.lastIndexOf('/'));
  const relative = contentsPath(parent);
  const current: string[] = [];
  for (const part of relative.split('/').filter(Boolean)) {
    current.push(part);
    const path = current.join('/');
    try {
      const model = await contents.get(path, { content: false });
      if (model.type !== 'directory') {
        throw new Error(`Not a directory: /drive/${path}`);
      }
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
      await contents.save(path, { type: 'directory' });
      const created = await contents
        .get(path, { content: false })
        .catch(() => null);
      if (created?.type !== 'directory') {
        throw new Error(`Could not create directory: /drive/${path}`);
      }
    }
  }
}

async function executeCockle(
  app: JupyterFrontEnd,
  command: string,
  cwd: string,
  timeout: number,
  signal: AbortSignal
): Promise<ICockleResult> {
  const { shellName } = (await app.commands.execute(SHELL_COMMANDS.start, {
    cwd: DRIVE
  })) as { shellName: string };
  let shuttingDown: Promise<void> | undefined;
  const shutdown = () => {
    shuttingDown ??= app.commands
      .execute(SHELL_COMMANDS.shutdown, { shellName })
      .then(
        () => {},
        error => {
          console.warn('Pi: cannot shut down the cockle shell', error);
        }
      );
    return shuttingDown;
  };
  try {
    throwIfAborted(signal);
    const execution = app.commands.execute(SHELL_COMMANDS.execute, {
      code: `cd ${quote(cwd)} && ${command}`,
      shellName,
      timeout
    });
    const result = await abortable(execution, signal, () => {
      void shutdown();
    });
    if (!isCockleResult(result)) {
      throw new Error('The cockle shell returned an invalid result');
    }
    return result;
  } finally {
    await shutdown();
  }
}

function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => void
): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      onAbort();
      reject(signal.reason ?? new Error('Shell command aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
    void promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

async function approveWorkspaceContext(
  root: string,
  candidates: IContextCandidate[],
  signal: AbortSignal
): Promise<void> {
  throwIfAborted(signal);
  const listing = candidates
    .map(c => `${c.relative} (${c.size ?? 'unknown'} bytes)`)
    .join('\n');
  const dialog = new Dialog({
    title: 'Allow Pi to read workspace instructions?',
    body: `Workspace: ${root}\n\n${listing}`,
    buttons: [Dialog.cancelButton(), Dialog.okButton({ label: 'Allow' })]
  });
  const abort = () => dialog.dispose();
  signal.addEventListener('abort', abort, { once: true });
  let result: Dialog.IResult<unknown>;
  try {
    result = await dialog.launch();
  } catch {
    throwIfAborted(signal);
    throw new Error('The workspace context request was cancelled');
  } finally {
    signal.removeEventListener('abort', abort);
  }
  throwIfAborted(signal);
  if (!result.button.accept) {
    throw new Error('The workspace context request was not approved');
  }
}

function filePath(value: unknown): string {
  const input = requiredString(value, 'path').replace(/\\/g, '/');
  const driveAbsolute = input === DRIVE || input.startsWith(`${DRIVE}/`);
  const relative = driveAbsolute ? input.slice(DRIVE.length) : input;
  const segments: string[] = [];
  for (const part of relative.split('/')) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      if (segments.length === 0) {
        throw new Error('File access is limited to /drive');
      }
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  const absolute = segments.length ? `${DRIVE}/${segments.join('/')}` : DRIVE;
  if (absolute === `${DRIVE}/.pi/agent/auth.json`) {
    throw new Error('The Pi credential file is not accessible to tools');
  }
  return absolute;
}

function contentsPath(absolutePath: string): string {
  return absolutePath === DRIVE ? '' : absolutePath.slice(DRIVE.length + 1);
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Host call arguments must be an object');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Host call requires a string ${name}`);
  }
  return value;
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    status?: unknown;
    response?: { status?: unknown };
  };
  return candidate.status === 404 || candidate.response?.status === 404;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Host call aborted');
  }
}

function isCockleResult(value: unknown): value is ICockleResult {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const result = value as Partial<ICockleResult>;
  return (
    (result.status === 'ok' ||
      result.status === 'error' ||
      result.status === 'timeout') &&
    typeof result.output === 'string' &&
    (typeof result.exitCode === 'number' || result.exitCode === null) &&
    typeof result.message === 'string'
  );
}
