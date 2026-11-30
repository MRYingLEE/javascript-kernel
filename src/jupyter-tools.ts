import { Buffer } from "buffer";
import fs from "fs";
import path from "path";
import { minimatch } from "minimatch";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
  type GrepToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

const HOST_ID = "jupyter-host";
const DRIVE = "/drive";
const MAX_WALK_ENTRIES = 20000;
const MAX_GREP_FILE_SIZE = 1024 * 1024;
const MAX_GREP_MATCHES = 100;
const MAX_OUTPUT_LINES = 1000;
const COMMAND_HOST_ID = "jupyter-ai-command-tools";
const MIME_TYPE = /^[a-z]+\/[\w.+-]+$/;
const MODEL_TEXT_TYPES = new Set([
  "application/json",
  "text/latex",
  "text/markdown",
  "text/plain",
]);
const MODEL_IMAGE_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const MAX_MODEL_IMAGES = 4;

interface IHostApi {
  call(
    hostId: string,
    method: string,
    args?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

interface IFileStat {
  exists: boolean;
  type?: "file" | "directory" | "notebook";
  size?: number;
}

interface IFileRead {
  content: string;
  encoding: "utf8" | "base64";
}

interface ICockleResult {
  status: "ok" | "error" | "timeout";
  output: string;
  exitCode: number | null;
  message: string;
}

export interface IJupyterToolsOptions {
  cwd?: string;
  includeShell?: boolean;
  includeJupyterCommands?: boolean;
}

/**
 * Create Pi's file and cockle tools backed by the JavaScript kernel host.
 * File writes and shell calls require approval in the JupyterLab host.
 */
export function createJupyterTools(
  options: IJupyterToolsOptions = {},
): ToolDefinition[] {
  const cwd = options.cwd ?? DRIVE;
  const fileOperations = {
    access: async (absolutePath: string) => {
      const stat = await getStat(absolutePath);
      if (!stat.exists) {
        throw new Error(`No such file or directory: ${absolutePath}`);
      }
    },
    readFile: async (absolutePath: string) => {
      if (isPiTemporaryPath(absolutePath)) {
        return Buffer.from(await fs.promises.readFile(absolutePath));
      }
      const result = asFileRead(
        await callHost("file.read", { path: absolutePath }),
      );
      return Buffer.from(
        result.content,
        result.encoding === "base64" ? "base64" : "utf8",
      );
    },
    detectImageMimeType: async (absolutePath: string) =>
      imageMime(absolutePath),
  };
  const writeOperations = {
    ...fileOperations,
    writeFile: async (absolutePath: string, content: string) => {
      await callHost("file.write", { path: absolutePath, content });
    },
  };
  const listingOperations = {
    exists: async (absolutePath: string) =>
      (await getStat(absolutePath)).exists,
    stat: async (absolutePath: string) => {
      const stat = await getStat(absolutePath);
      if (!stat.exists) {
        throw new Error(`No such file or directory: ${absolutePath}`);
      }
      return { isDirectory: () => stat.type === "directory" };
    },
    readdir: async (absolutePath: string) =>
      isPiTemporaryPath(absolutePath)
        ? fs.promises.readdir(absolutePath)
        : asStringArray(await callHost("file.list", { path: absolutePath })),
  };
  const findOperations = {
    exists: async (absolutePath: string) =>
      (await getStat(absolutePath)).exists,
    glob: async (
      pattern: string,
      searchRoot: string,
      options: { ignore: string[]; limit: number },
    ) => {
      const rootStat = await getStat(searchRoot);
      if (!rootStat.exists) {
        return [];
      }
      if (rootStat.type !== "directory") {
        const relative = path.posix.relative(cwd, searchRoot);
        return minimatch(relative, pattern, { dot: true, matchBase: true })
          ? [searchRoot]
          : [];
      }
      const files = await walkFiles(searchRoot);
      return files
        .filter((file) => {
          const relative = path.posix.relative(searchRoot, file.path);
          return (
            !options.ignore.some((ignore) =>
              minimatch(relative, ignore, { dot: true, matchBase: true }),
            ) && minimatch(relative, pattern, { dot: true, matchBase: true })
          );
        })
        .slice(0, options.limit)
        .map((file) => file.path);
    },
  };

  const tools = [
    createReadToolDefinition(cwd, { operations: fileOperations }),
    createWriteToolDefinition(cwd, {
      operations: {
        writeFile: writeOperations.writeFile,
        mkdir: async () => {},
      },
    }),
    createEditToolDefinition(cwd, { operations: writeOperations }),
    createLsToolDefinition(cwd, { operations: listingOperations }),
    createFindToolDefinition(cwd, { operations: findOperations }),
    createGrepTool(cwd),
    ...(options.includeShell === false ? [] : [createCockleBashTool(cwd)]),
    ...(options.includeJupyterCommands ? createJupyterCommandTools() : []),
  ];

  return tools as ToolDefinition[];
}

function createJupyterCommandTools(): ToolDefinition[] {
  const discover = defineTool({
    name: "discover_commands",
    label: "Discover Commands",
    description:
      "Find JupyterLab commands, including their IDs and argument schemas.",
    promptSnippet: "Find available JupyterLab commands",
    promptGuidelines: [
      'Search for commands with the query "jupyterlab-ai-commands".',
    ],
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      additionalProperties: false,
    } as ToolDefinition["parameters"],
    async execute(_toolCallId, params, signal) {
      const result = await callCommandHost("commands.discover", params, signal);
      return {
        content: [
          { type: "text", text: JSON.stringify(result) ?? "No commands found" },
        ],
        details: undefined,
      };
    },
  });
  const execute = defineTool({
    name: "execute_command",
    label: "Execute Command",
    description: "Execute an approved JupyterLab command with its arguments.",
    promptSnippet: "Run an approved JupyterLab command",
    promptGuidelines: [
      "Discover commands before using them; never guess a command ID.",
      "Provide args as an object matching the discovered argument schema.",
      "For code execution, start a kernel and then use jupyterlab-ai-commands:execute-in-kernel.",
    ],
    parameters: {
      type: "object",
      properties: {
        commandId: { type: "string" },
        args: { type: "object", additionalProperties: true },
      },
      required: ["commandId"],
      additionalProperties: false,
    } as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const result = await callCommandHost("commands.execute", params, signal);
      const { content, mimeBundles } = commandResultContent(result);
      const record = asRecord(
        result,
        "The Jupyter command returned an invalid result",
      );
      return {
        content,
        details: { result, mimeBundles },
        isError: record.success === false,
      };
    },
  });
  return [discover, execute] as ToolDefinition[];
}

async function callCommandHost(
  method: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const host = (
    globalThis as typeof globalThis & {
      JupyterKernelHost?: IHostApi;
    }
  ).JupyterKernelHost;
  if (!host) {
    throw new Error(
      "The Jupyter command bridge is unavailable. Enable the Pi Lite command bridge.",
    );
  }
  return host.call(COMMAND_HOST_ID, method, args, signal);
}

function commandResultContent(value: unknown): {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  >;
  mimeBundles: Array<Record<string, unknown>>;
} {
  const serialized = JSON.stringify(value);
  const modelValue =
    serialized === undefined ? undefined : JSON.parse(serialized);
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  const visit = (item: unknown, isBundle = false): unknown => {
    if (Array.isArray(item)) {
      return item.map((entry) => visit(entry));
    }
    if (!isPlainObject(item)) {
      return item;
    }
    return Object.fromEntries(
      Object.entries(item).map(([key, entry]) => {
        if (!isBundle || !MIME_TYPE.test(key) || MODEL_TEXT_TYPES.has(key)) {
          return [key, visit(entry, key === "data")];
        }
        if (
          MODEL_IMAGE_TYPES.has(key) &&
          typeof entry === "string" &&
          images.length < MAX_MODEL_IMAGES
        ) {
          images.push({
            type: "image",
            data: entry.replace(/\s/g, ""),
            mimeType: key,
          });
          return [key, "[attached image]"];
        }
        return [key, `[${key} output]`];
      }),
    );
  };
  const text = JSON.stringify(visit(modelValue)) ?? "Command completed";
  return {
    content: [{ type: "text", text }, ...images],
    mimeBundles: collectMimeBundles(value),
  };
}

function collectMimeBundles(value: unknown): Array<Record<string, unknown>> {
  const bundles: Array<Record<string, unknown>> = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!isPlainObject(item)) {
      return;
    }
    if (
      isPlainObject(item.data) &&
      Object.keys(item.data).some((key) => MIME_TYPE.test(key))
    ) {
      bundles.push(item.data);
    }
    for (const [key, entry] of Object.entries(item)) {
      if (key !== "data") {
        visit(entry);
      }
    }
  };
  visit(value);
  return bundles;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(message);
  }
  return value;
}

function createCockleBashTool(cwd: string) {
  const tool = createBashToolDefinition(cwd, {
    operations: {
      exec: async (command, workingDirectory, { onData, signal, timeout }) => {
        const result = asCockleResult(
          await callHost(
            "shell.exec",
            {
              command,
              cwd: workingDirectory,
              timeout,
            },
            signal,
          ),
        );
        if (result.output) {
          onData(Buffer.from(result.output));
        }
        if (result.status === "timeout") {
          throw new Error(`timeout:${timeout ?? 120}`);
        }
        return { exitCode: result.exitCode ?? 1 };
      },
    },
    exposeSessionEnvironment: false,
  });
  return { ...tool, executionMode: "sequential" as const };
}

function createGrepTool(cwd: string) {
  const tool = createGrepToolDefinition(cwd);
  type GrepExecute = NonNullable<typeof tool.execute>;
  type GrepContext = Parameters<GrepExecute>[4];
  return {
    ...tool,
    description:
      "Search file contents using JavaScript regular expressions. Returns matching lines with file paths and line numbers.",
    promptSnippet: "Search file contents for patterns",
    async execute(
      _toolCallId: string,
      params: GrepToolInput,
      signal: AbortSignal | undefined,
      _onUpdate: Parameters<GrepExecute>[3],
      context: GrepContext,
    ) {
      const base = context?.cwd || cwd;
      const root = path.posix.resolve(base, params.path || ".");
      const limit = Math.max(1, Math.floor(params.limit ?? MAX_GREP_MATCHES));
      const contextLines = Math.max(0, Math.floor(params.context ?? 0));
      const glob = params.glob?.replace(/^(?:\.\/)+/, "");
      const regex = new RegExp(
        params.literal
          ? params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : params.pattern,
        params.ignoreCase ? "i" : "",
      );
      const stat = await getStat(root);
      if (!stat.exists) {
        throw new Error(`No such file or directory: ${root}`);
      }
      const files =
        stat.type === "directory"
          ? await walkFiles(root, signal)
          : [{ path: root, size: stat.size ?? 0 }];
      const output: string[] = [];
      let matches = 0;
      let skippedLarge = 0;
      for (const file of files) {
        if (signal?.aborted) {
          throw signal.reason ?? new Error("Search aborted");
        }
        if (matches >= limit || output.length >= MAX_OUTPUT_LINES) {
          break;
        }
        if (file.size > MAX_GREP_FILE_SIZE || imageMime(file.path)) {
          skippedLarge++;
          continue;
        }
        const relative = path.posix.relative(root, file.path);
        if (
          glob &&
          !minimatch(relative, glob, { dot: true, matchBase: true })
        ) {
          continue;
        }
        const fileContents = asFileRead(
          await callHost("file.read", { path: file.path }, signal),
        );
        const text = fileContents.content;
        if (text.includes("\u0000")) {
          continue;
        }
        const lines = text.split("\n");
        const display = path.posix.relative(base, file.path) || file.path;
        for (let index = 0; index < lines.length && matches < limit; index++) {
          if (!regex.test(lines[index])) {
            continue;
          }
          matches++;
          const start = Math.max(0, index - contextLines);
          const end = Math.min(lines.length - 1, index + contextLines);
          for (let current = start; current <= end; current++) {
            const separator = current === index ? ":" : "-";
            const { text: line } = truncateLine(
              lines[current].replace(/\r/g, ""),
            );
            output.push(
              `${display}${separator}${current + 1}${separator} ${line}`,
            );
          }
        }
      }
      const notices: string[] = [];
      if (matches >= limit) {
        notices.push(`${limit} matches limit reached`);
      }
      if (skippedLarge) {
        notices.push(`${skippedLarge} large or binary files skipped`);
      }
      const truncation = truncateHead(output.join("\n"), {
        maxLines: MAX_OUTPUT_LINES,
      });
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} output limit reached`);
      }
      const text = output.length ? truncation.content : "No matches found";
      const suffix = notices.length ? `\n\n[${notices.join(". ")}]` : "";
      return {
        content: [{ type: "text", text: text + suffix }],
        details: undefined,
      };
    },
  };
}

async function walkFiles(
  root: string,
  signal?: AbortSignal,
): Promise<Array<{ path: string; size: number }>> {
  const files: Array<{ path: string; size: number }> = [];
  const pending = [root];
  let visited = 0;
  while (pending.length && visited < MAX_WALK_ENTRIES) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Search aborted");
    }
    const directory = pending.shift()!;
    const names = isPiTemporaryPath(directory)
      ? await fs.promises.readdir(directory)
      : asStringArray(await callHost("file.list", { path: directory }, signal));
    for (const name of names) {
      const absolutePath = path.posix.join(directory, name);
      const stat = await getStat(absolutePath, signal);
      visited++;
      if (stat.type === "directory") {
        if (
          ![
            ".git",
            "node_modules",
            "__pycache__",
            ".ipynb_checkpoints",
          ].includes(name)
        ) {
          pending.push(absolutePath);
        }
      } else if (stat.exists) {
        files.push({ path: absolutePath, size: stat.size ?? 0 });
      }
      if (visited >= MAX_WALK_ENTRIES) {
        break;
      }
    }
  }
  return files;
}

async function getStat(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<IFileStat> {
  if (isPiTemporaryPath(absolutePath)) {
    try {
      const stat = await fs.promises.stat(absolutePath);
      return {
        exists: true,
        type: stat.isDirectory() ? "directory" : "file",
        size: stat.size,
      };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return { exists: false };
      }
      throw error;
    }
  }
  return asFileStat(
    await callHost("file.stat", { path: absolutePath }, signal),
  );
}

function isPiTemporaryPath(value: string): boolean {
  return value === "/tmp" || /^\/tmp\/pi-[^/]+$/.test(value);
}

function asFileStat(value: unknown): IFileStat {
  if (!value || typeof value !== "object") {
    throw new Error("The Jupyter host returned an invalid file stat");
  }
  const stat = value as Partial<IFileStat>;
  if (
    typeof stat.exists !== "boolean" ||
    (stat.type !== undefined &&
      stat.type !== "file" &&
      stat.type !== "directory" &&
      stat.type !== "notebook") ||
    (stat.size !== undefined && typeof stat.size !== "number")
  ) {
    throw new Error("The Jupyter host returned an invalid file stat");
  }
  return {
    exists: stat.exists,
    type: stat.type,
    size: stat.size,
  };
}

function asFileRead(value: unknown): IFileRead {
  if (!value || typeof value !== "object") {
    throw new Error("The Jupyter host returned invalid file contents");
  }
  const result = value as Partial<IFileRead>;
  if (
    typeof result.content !== "string" ||
    (result.encoding !== "utf8" && result.encoding !== "base64")
  ) {
    throw new Error("The Jupyter host returned invalid file contents");
  }
  return { content: result.content, encoding: result.encoding };
}

function asStringArray(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new Error("The Jupyter host returned an invalid directory listing");
  }
  return value;
}

function asCockleResult(value: unknown): ICockleResult {
  if (!value || typeof value !== "object") {
    throw new Error("The cockle shell returned an invalid result");
  }
  const result = value as Partial<ICockleResult>;
  if (
    (result.status !== "ok" &&
      result.status !== "error" &&
      result.status !== "timeout") ||
    typeof result.output !== "string" ||
    (typeof result.exitCode !== "number" && result.exitCode !== null) ||
    typeof result.message !== "string"
  ) {
    throw new Error("The cockle shell returned an invalid result");
  }
  return {
    status: result.status,
    output: result.output,
    exitCode: result.exitCode,
    message: result.message,
  };
}

export async function callHost(
  method: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const host = (
    globalThis as typeof globalThis & {
      JupyterKernelHost?: IHostApi;
    }
  ).JupyterKernelHost;
  if (!host) {
    throw new Error(
      "The JavaScript kernel host bridge is unavailable. Enable the JavaScript kernel host-tools extension.",
    );
  }
  return host.call(HOST_ID, method, args, signal);
}

function imageMime(file: string): string | undefined {
  switch (path.posix.extname(file).toLowerCase()) {
    case ".gif":
      return "image/gif";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return undefined;
  }
}
